<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useAtlas } from "./atlas";
import { demoFrame } from "./demo";
import { key, same, type Point } from "./model";
import { W, H, diamond, tileText, unproject, type Camera } from "./map/grid";
import { Painter, home, type Layers } from "./map/render";
import Icon from "./Icon.vue";
import Compass from "./Compass.vue";

const props = defineProps<{ preview?: boolean }>();
const a = useAtlas();
const canvas = ref<HTMLCanvasElement>(),
  layerMenu = ref(false);
const preview = props.preview ? demoFrame(48) : undefined;
const view = computed(() => preview || a.board);
const painter = new Painter(!props.preview);
const layers = reactive<Layers>({ grid: false, units: true, cities: true, plans: true, bonuses: false });
const layerText = {
  grid: "菱形格网",
  cities: "城市名称",
  units: "可见单位",
  plans: "计划位置",
  bonuses: "特产标记",
};
const hover = ref<Point>(),
  pointer = ref<Point>();
const hovered = computed(() => {
  const p = hover.value;
  if (!p) return "";
  const t = view.value.tiles.find((t) => same(t, p));
  const names = [...view.value.cities, ...view.value.foreignCities, ...view.value.units, ...view.value.foreignUnits]
    .filter((u) => same(u, p))
    .map((u) => u.name);
  return t ? [key(p), tileText(t), ...names].join("   ") : "";
});
let w = 0,
  h = 0,
  ratio = 1;
let cam: Camera = { x: 0, y: 0, scale: 1 };
let manual = false,
  frame = 0,
  tween: { from: Camera; to: Camera; at: number } | null = null;
let lastTurn: number | null = null,
  at = -1000,
  reveal = false;
const growing = new Map<string, number>();
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
const level = ref("地区"),
  dragging = ref(false);
const fresh = computed(() =>
  props.preview || a.comparing ? [] : a.deltas.filter((d) => d.kind === "cityAdded").map((d) => d.city!)
);
function draw(now: number) {
  frame = 0;
  if (!canvas.value || !w || !h) return;
  if (tween) {
    const t = Math.min(1, Math.max(0, (now - tween.at) / 310)),
      k = 1 - Math.pow(1 - t, 3);
    const { from, to } = tween;
    cam = {
      x: from.x + (to.x - from.x) * k,
      y: from.y + (to.y - from.y) * k,
      scale: from.scale + (to.scale - from.scale) * k,
    };
    if (t >= 1) tween = null;
  }
  level.value = cam.scale < 0.46 ? "世界" : cam.scale > 1.9 ? "城市" : "地区";
  const c = canvas.value.getContext("2d")!;
  c.setTransform(ratio, 0, 0, ratio, 0, 0);
  const progress =
    reduced.matches || props.preview || a.comparing
      ? 1
      : 1 - Math.pow(1 - Math.max(0, Math.min(1, (now - at) / 550)), 3);
  painter.paint(c, {
    width: w,
    height: h,
    view: view.value,
    decorative: props.preview,
    layers,
    camera: cam,
    fresh: fresh.value,
    reveal,
    growing,
    hover: hover.value,
    selected: props.preview ? undefined : a.featured,
    markers: props.preview ? [] : a.markers,
    progress,
  });
  if (tween || (progress < 1 && (fresh.value.length || growing.size || reveal))) redraw();
}
function redraw() {
  if (!frame) frame = requestAnimationFrame(draw);
}
function change(to: Camera, animate = true) {
  if (painter.tiles.size) {
    const box = painter.box;
    to.x = Math.min(box.maxX + 1, Math.max(box.minX - 1, to.x));
    to.y = Math.min(box.maxY + 1, Math.max(box.minY - 1, to.y));
  }
  if (animate && !reduced.matches) tween = { from: cam, to, at: performance.now() };
  else {
    tween = null;
    cam = to;
  }
  redraw();
}
function reset(animate = true) {
  manual = false;
  change(home(view.value, w, h, !!props.preview || a.demo), animate);
}
function measure() {
  const el = canvas.value;
  if (!el) return;
  const { width, height } = el.getBoundingClientRect();
  if (!width || !height) return;
  w = width;
  h = height;
  ratio = Math.min(2, window.devicePixelRatio || 1);
  el.width = Math.round(w * ratio);
  el.height = Math.round(h * ratio);
  if (!manual) reset(false);
  else redraw();
}
function setData(next = view.value, previous?: typeof next) {
  hover.value = undefined;
  if (!next.tiles.length) {
    if (a.pending && !props.preview) return;
    painter.setTerrain([]);
    redraw();
    return;
  }
  const first = !painter.tiles.size;
  const oldTiles = painter.tiles;
  painter.setTerrain(next.tiles);
  growing.clear();
  reveal = false;
  if (next.turn != null && !a.comparing && !props.preview) {
    const forward = lastTurn != null && lastTurn <= next.turn && !first;
    // Fade only when the new explored area is a superset. A rewind must
    // immediately hide every square the player had not discovered yet.
    reveal =
      forward && oldTiles.size < painter.tiles.size && [...oldTiles.keys()].every((k) => painter.tiles.has(k));
    let founded = false;
    if (forward && previous?.turn === lastTurn)
      for (const city of next.cities) {
        const was = previous.cities.find((c) => same(c, city));
        if (!was) founded = true;
        else if ((was.size ?? 0) < (city.size ?? 0)) growing.set(key(city), was.size || 1);
      }
    if (founded || reveal || growing.size || lastTurn !== next.turn) at = performance.now();
    lastTurn = next.turn;
  }
  if (first && !manual && w) reset(false);
  redraw();
}
const observer = new ResizeObserver(measure);
onMounted(() => {
  setData();
  measure();
  observer.observe(canvas.value!);
  window.addEventListener("resize", measure);
});
onBeforeUnmount(() => {
  observer.disconnect();
  cancelAnimationFrame(frame);
  painter.dispose();
  window.removeEventListener("resize", measure);
});
watch(view, setData);
if (!props.preview) {
  watch(
    [() => a.comparison, () => view.value.turn, () => a.comparing, () => a.scrubbing, () => a.film],
    ([base, _, comparing, scrubbing, film], _old, cleanup) => {
      if (a.demo || !base || base.tiles.length < 1200 || comparing || scrubbing || film) return;
      let cancel: (() => void) | undefined;
      // The previous buffer is also used while fading newly explored land.
      const delay = reveal && !reduced.matches ? 600 : 120;
      const timer = setTimeout(() => {
        if (!document.hidden) cancel = painter.prepare(base.tiles);
      }, delay);
      cleanup(() => {
        clearTimeout(timer);
        cancel?.();
      });
    },
    { immediate: true, flush: "post" }
  );
}
watch(
  () => a.pending,
  (v) => {
    if (!v && !view.value.tiles.length) setData();
  }
);
watch([layers, hover, fresh, () => a.markers, () => a.featured], redraw);
watch(
  () => a.source,
  () => {
    manual = false;
    lastTurn = null;
  }
);
watch(
  () => a.target,
  (p) => {
    if (!p || props.preview) return;
    manual = true;
    change({ ...p, scale: Math.max(cam.scale, a.follow ? 1.1 : 1.55) });
  }
);
function explore() {
  manual = true;
  a.follow = false;
  layerMenu.value = false;
}
function zoom(factor: number, anchor: Point = { x: w / 2, y: h / 2 }, animate = true) {
  explore();
  const here = unproject(anchor, cam, w, h);
  const scale = Math.min(4.5, Math.max(0.025, (tween?.to.scale || cam.scale) * factor));
  change(
    { x: here.x - (anchor.x - w / 2) / (W * scale), y: here.y - (anchor.y - h / 2) / (H * scale), scale },
    animate
  );
}
function preset(label: string) {
  explore();
  if (label === "世界") return change(home(view.value, w, h, false, true));
  const viewNow = view.value;
  const p = a.featured || viewNow.cities[0] || viewNow.units.find((u) => u.index === viewNow.activeUnit);
  if (label === "地区") {
    const region = home(viewNow, w, h, a.demo);
    if (region.scale >= 0.46) return change(region);
  }
  change({ x: p?.x ?? cam.x, y: p?.y ?? cam.y, scale: label === "地区" ? 1 : 2.65 });
}
const fingers = new Map<number, Point>();
const point = (event: MouseEvent) => {
  const box = canvas.value!.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
};
function hit(p: Point) {
  const found = painter.hits.findLast((r) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom);
  if (found) return { x: found.x, y: found.y };
  const tile = diamond(unproject(p, cam, w, h));
  return painter.tiles.has(key(tile)) ? tile : undefined;
}
const distance = (p: Point, b: Point) => Math.hypot(p.x - b.x, p.y - b.y);
let down: Point;
function start(event: PointerEvent) {
  if (props.preview || event.button !== 0) return;
  canvas.value!.setPointerCapture(event.pointerId);
  down = point(event);
  fingers.set(event.pointerId, down);
  if (fingers.size > 1) dragging.value = true;
  layerMenu.value = false;
  hover.value = undefined;
}
function move(event: PointerEvent) {
  if (props.preview) return;
  const p = point(event),
    old = fingers.get(event.pointerId);
  if (!old) {
    if (!fingers.size && event.pointerType === "mouse") {
      pointer.value = p;
      hover.value = hit(p);
    }
    return;
  }
  if (!dragging.value && distance(p, down) < 4) return;
  dragging.value = true;
  explore();
  tween = null;
  fingers.set(event.pointerId, p);
  const other = [...fingers.entries()].find(([id]) => id !== event.pointerId)?.[1];
  if (other) zoom(distance(p, other) / Math.max(0.1, distance(old, other)), other, false);
  else
    change(
      { ...cam, x: cam.x - (p.x - old.x) / (W * cam.scale), y: cam.y - (p.y - old.y) / (H * cam.scale) },
      false
    );
}
function end(event: PointerEvent) {
  if (!fingers.delete(event.pointerId)) return;
  if (!dragging.value && event.type === "pointerup") {
    const p = hit(point(event));
    if (p) {
      a.follow = false;
      a.locate(p, false);
    } else {
      a.chosen = undefined;
      if (a.panel === "tile") a.selectPanel("journal");
    }
  }
  if (!fingers.size) dragging.value = false;
}
function wheel(event: WheelEvent) {
  if (props.preview) return;
  event.preventDefault();
  hover.value = undefined;
  zoom(Math.exp(-Math.min(180, Math.max(-180, event.deltaY)) * 0.0028), point(event), false);
}
function keydown(e: KeyboardEvent) {
  if (e.key === "+" || e.key === "=") zoom(1.25);
  else if (e.key === "-") zoom(0.8);
  else if (e.key === "Home") reset();
  else if (e.key.toLowerCase() === "g") layers.grid = !layers.grid;
  else return;
  e.preventDefault();
}
</script>

<template>
  <canvas
    ref="canvas"
    class="map-canvas"
    :class="{ dragging, fetching: !preview && a.pending && !view.tiles.length }"
    :tabindex="preview ? -1 : 0"
    :aria-label="preview ? '示例地图' : '已探索地图，可拖动、滚轮缩放，G 切换格网，Home 复位'"
    @pointerdown="start"
    @pointermove="move"
    @pointerup="end"
    @pointercancel="end"
    @pointerleave="hover = undefined"
    @wheel="wheel"
    @keydown="keydown"
    @dblclick="!preview && zoom(1.6, point($event))"
  />
  <Compass v-if="preview || view.tiles.length" />
  <template v-if="!preview && view.tiles.length">
    <div
      v-if="hovered && pointer"
      class="tip"
      :style="{
        left: Math.min(w - 8, Math.max(8, pointer.x)) + 'px',
        top: (pointer.y < 110 ? pointer.y + 24 : pointer.y - 50) + 'px',
        transform: pointer.x > w * 0.67 ? 'translateX(-100%)' : pointer.x > w * 0.33 ? 'translateX(-50%)' : '',
      }"
    >
      {{ hovered }}
    </div>
    <div class="tools glass">
      <button title="缩小" aria-label="缩小" @click="zoom(0.75)"><Icon name="minus" /></button>
      <button title="放大" aria-label="放大" @click="zoom(4 / 3)"><Icon name="plus" /></button>
      <button title="重置视野" aria-label="重置视野" @click="reset()"><Icon name="target" /></button>
      <button
        title="菱形格网"
        aria-label="菱形格网"
        :aria-pressed="layers.grid"
        @click="layers.grid = !layers.grid"
      >
        <Icon name="grid" />
      </button>
      <button
        title="地图图层与视角"
        aria-label="地图图层与视角"
        :aria-expanded="layerMenu"
        @click="layerMenu = !layerMenu"
      >
        <Icon name="layers" />
      </button>
    </div>
    <section v-if="layerMenu" class="layers glass" aria-label="地图图层">
      <div class="switches">
        <button
          v-for="label in ['世界', '地区', '城市']"
          :key="label"
          :class="{ active: level === label }"
          :aria-pressed="level === label"
          @click="preset(label)"
        >
          {{ label }}
        </button>
      </div>
      <label v-for="(text, k) in layerText" :key="k"><input type="checkbox" v-model="layers[k]" />{{ text }}</label>
      <label v-if="a.current"><input type="checkbox" v-model="a.follow" />跟随新城与现役单位</label>
      <small>已探索 {{ view.tiles.length }} 格 · {{ level }}视角</small>
    </section>
  </template>
</template>
