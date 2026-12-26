<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import type { TileBrief } from "../src/types";
import { bounds, H, W, terrainIndex } from "./map/grid";
import { makeRelief } from "./map/terrain";

const props = defineProps<{ map: string; markers?: [number, number][] }>();
const canvas = ref<HTMLCanvasElement>();
const viewBox = ref("");
const radius = ref(0);
const width = 800, height = 400;

// One thumbnail per active source. Clock, lease and turn updates never rebuild
// the terrain. For large worlds use one flat path per terrain rather than
// generating thousands of relief stamps that would only occupy a pixel.
function draw() {
  const ctx = canvas.value!.getContext("2d")!;
  ctx.clearRect(0, 0, width, height);
  viewBox.value = "";
  const bytes = atob(props.map);
  if (!bytes.length || bytes.length % 6) return;
  const u16 = (i: number) => bytes.charCodeAt(i) + 256 * bytes.charCodeAt(i + 1);
  const tiles: TileBrief[] = [];
  for (let i = 0; i < bytes.length; i += 6) {
    tiles.push({ x: u16(i), y: u16(i + 2), t: bytes.charCodeAt(i + 4), f: bytes.charCodeAt(i + 5) });
  }
  const { minX, maxX, minY, maxY } = bounds(tiles);
  const scale = Math.min(3, width / ((maxX - minX + 4) * W), height / ((maxY - minY + 5) * H));
  const x = (minX + maxX) * W / 2 - width / 2 / scale;
  const y = (minY + maxY) * H / 2 - height / 2 / scale;
  viewBox.value = [x, y, width / scale, height / scale].join(" ");
  radius.value = (tiles.length > 400 ? 6 : 9) / scale;
  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(-x, -y);
  if (tiles.length <= 400) {
    const img = makeRelief(tiles, width * height);
    ctx.drawImage(img.canvas, img.origin.x, img.origin.y, img.width, img.height);
  } else {
    const colors = ["#a59e88", "#e9b678", "#d4bb74", "#a0ba71", "#4c8a58", "#ba9164",
      "#89857b", "#bea78b", "#e5eeea", "#8aa576", "#45725c", "#286e76"];
    const paths = colors.map(() => new Path2D());
    for (const tile of tiles) {
      const p = paths[terrainIndex(tile.t) + 1], x = tile.x * W, y = tile.y * H;
      p.moveTo(x, y - H);
      p.lineTo(x + W, y);
      p.lineTo(x, y + H);
      p.lineTo(x - W, y);
      p.closePath();
    }
    paths.forEach((p, i) => {
      ctx.fillStyle = ctx.strokeStyle = colors[i];
      ctx.lineWidth = 0.75 / scale;
      ctx.fill(p);
      ctx.stroke(p);
    });
  }
  ctx.restore();
}
watch(() => props.map, draw);
onMounted(draw);
</script>

<template>
  <canvas ref="canvas" :width="width" :height="height" aria-hidden="true" />
  <svg v-if="viewBox" :viewBox="viewBox" aria-hidden="true">
    <circle v-for="([x, y], i) in markers" :key="i" :cx="x * W" :cy="y * H" :r="radius"
      fill="#ab3f22" stroke="#fff7d8" :stroke-width="radius * 0.45" />
  </svg>
</template>

<style scoped>
canvas, svg { position:absolute; inset:0; width:100%; height:100%; object-fit:contain }
</style>
