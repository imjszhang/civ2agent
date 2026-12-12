<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useAtlas } from "./atlas";
import { boardRow, changes, milestones, position, year, type Row } from "./model";
import { parseStrategy, plannedSites } from "./strategy";
import { filmCamera, Painter } from "./map/render";
import { message } from "./api";

import Icon from "./Icon.vue";

const a = useAtlas();
const canvas = ref<HTMLCanvasElement>(),
  cursor = ref(0),
  ready = ref(false),
  playing = ref(false),
  recording = ref(false);
const error = ref(""),
  chapters: { image: HTMLCanvasElement; title: string; caption: string[]; row: Row }[] = [];
const headingFont = 'bold 44px "Songti SC",SimSun,serif';
const captionFont = '23px "PingFang SC","Microsoft YaHei",sans-serif';
function wrap(c: CanvasRenderingContext2D, text: string, font: string, maxLines: number) {
  c.font = font;
  let line = "";
  const lines: string[] = [];
  for (const ch of text) {
    if (c.measureText(line + ch + "…").width > 1160) {
      if (lines.length === maxLines - 1) return [...lines, line + "…"];
      lines.push(line);
      line = "";
    }
    line += ch;
  }
  return [...lines, line];
}
const frameRows = a.rows.filter((r) => a.book?.frames.includes(r.turn));
const steps = milestones(frameRows);
const span = 4100;
const current = computed(() => Math.min(steps.length - 1, Math.floor(cursor.value / span)));
const duration = computed(() => chapters.length * span);
const format =
  typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function"
    ? ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/mp4"].find((type) =>
        MediaRecorder.isTypeSupported(type)
      )
    : undefined;
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let frame = 0,
  then = 0,
  closed = false;
let recorder: MediaRecorder | undefined;
async function prepare() {
  const artist = new Painter();
  const title = a.book?.index.title;
  if (!steps.length) throw new Error("当前年表没有可播放的快照。");
  for (const i of steps) {
    if (closed) return;
    const turn = frameRows[i].turn;
    const { board, text, warning } = await a.chapterAt(turn);
    if (closed) return;
    if (!board || !board.tiles.length) throw new Error(warning || "T" + turn + " 没有可播放的地图");
    const row = boardRow(board),
      events = changes(chapters.at(-1)?.row, row);
    const strategy = parseStrategy(text);
    const image = document.createElement("canvas");
    image.width = 1344;
    image.height = 756;
    const context = image.getContext("2d")!;
    const markers = plannedSites(strategy, board);
    const camera = filmCamera(board, markers);
    const fresh = events.filter((e) => e.kind === "cityAdded").map((e) => e.city!);
    artist.setTerrain(board.tiles);
    artist.paint(context, {
      view: board,
      camera,
      width: image.width,
      height: image.height,
      fresh,
      selected: position(board.cities.find((c) => fresh.includes(c.name || ""))),
      markers,
      layers: { cities: true, units: true, plans: true, grid: false, bonuses: false },
    });
    const titleText =
      strategy.title || (chapters.length && events[0]?.title) || title || board.civ?.name || "文明纪事";
    const facts = events
      .slice(0, 3)
      .map((e) => e.title + "  " + e.value)
      .join("    ·    ");
    const caption = strategy.plan ? "Agent 手记　" + strategy.plan.replace(/\s+/gu, " ") : facts || year(row.year);
    chapters.push({
      image,
      row,
      title: wrap(context, titleText, headingFont, 1)[0],
      caption: wrap(context, caption, captionFont, 2),
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}
function draw() {
  if (!canvas.value || !ready.value) return;
  const c = canvas.value.getContext("2d")!;
  const scene = chapters[current.value],
    row = scene.row;
  const t = (cursor.value - current.value * span) / span;
  const scale = reduced ? 1 : 1 + t * 0.05;
  c.save();
  c.translate(640, 360);
  c.scale(scale, scale);
  c.drawImage(scene.image, -672, -378);
  c.restore();
  const shade = c.createLinearGradient(0, 0, 0, 720);
  shade.addColorStop(0, "#04191fea");
  shade.addColorStop(0.28, "#04191f00");
  shade.addColorStop(0.58, "#04191f00");
  shade.addColorStop(0.88, "#04191fed");
  shade.addColorStop(1, "#04191f");
  c.fillStyle = shade;
  c.fillRect(0, 0, 1280, 720);
  c.fillStyle = "#f2cb85";
  c.font = "600 24px Georgia, sans-serif";
  c.fillText(
    "civ2agent    /    " +
      (a.demo ? "示例纪事" : "文明纪事") +
      "    ·    T" +
      row.turn +
      "    ·    " +
      year(row.year),
    57,
    66
  );
  c.textAlign = "right";
  c.fillText((row.cities?.length ?? "—") + " 城    /    " + (row.gold ?? "—") + " 金", 1220, 66);
  c.textAlign = "left";
  c.fillStyle = "#fff1c9";
  c.font = headingFont;
  c.fillText(scene.title, 57, 585);
  c.font = captionFont;
  scene.caption.forEach((line, i) => c.fillText(line, 57, 639 + i * 35));
  if (!reduced && t < 0.1) {
    c.fillStyle = `rgba(5,26,31,${0.35 * (1 - t * 10)})`;
    c.fillRect(0, 0, 1280, 720);
  }
}
function tick(now: number) {
  if (!playing.value || closed) return;
  cursor.value = Math.min(duration.value, cursor.value + Math.max(0, Math.min(150, now - then)));
  then = now;
  draw();
  if (cursor.value >= duration.value) {
    playing.value = false;
    if (recorder?.state === "recording") recorder.stop();
  } else frame = requestAnimationFrame(tick);
}
function toggle() {
  if (!ready.value || recording.value) return;
  playing.value = !playing.value;
  if (playing.value) {
    if (cursor.value >= duration.value) cursor.value = 0;
    then = performance.now();
    frame = requestAnimationFrame(tick);
  } else cancelAnimationFrame(frame);
}
function exportVideo() {
  if (!format || !canvas.value || recording.value) return;
  error.value = "";
  let stream: MediaStream | undefined;
  const release = () => {
    stream?.getTracks().forEach((track) => track.stop());
    recording.value = false;
  };
  try {
    if (playing.value) toggle();
    cursor.value = 0;
    draw();
    const chunks: Blob[] = [];
    stream = canvas.value.captureStream(24);
    recorder = new MediaRecorder(stream, { mimeType: format, videoBitsPerSecond: 6000000 });
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.onerror = () => {
      error.value = "视频编码失败";
      release();
    };
    recorder.onstop = () => {
      release();
      if (closed || error.value) return;
      if (chunks.length) {
        const url = URL.createObjectURL(new Blob(chunks, { type: format }));
        const link = document.createElement("a");
        link.href = url;
        link.download = "civ2agent-" + (a.source.id || "demo") + (format.includes("mp4") ? ".mp4" : ".webm");
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      } else error.value = "本次录制没有生成画面，请重试。";
    };
    recorder.start();
    toggle();
    recording.value = true;
  } catch (e) {
    release();
    error.value = message(e);
  }
}
onMounted(async () => {
  try {
    await prepare();
    if (!closed) {
      ready.value = true;
      draw();
      toggle();
    }
  } catch (e) {
    error.value = message(e);
  }
});
onBeforeUnmount(() => {
  closed = true;
  cancelAnimationFrame(frame);
  if (recorder?.state === "recording") recorder.stop();
});
</script>

<template>
  <section class="film" aria-label="文明纪事">
    <button class="film-close" aria-label="结束纪事" @click="a.film = false">
      <Icon name="cross" :size="24" />
    </button>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!ready">正在编排 {{ steps.length }} 个历史章节…</p>
    <canvas v-show="ready" ref="canvas" width="1280" height="720" />
    <footer v-if="ready">
      <button @click="toggle" :disabled="recording" :aria-label="playing ? '暂停' : '播放'">
        <Icon :name="playing ? 'pause' : 'play'" />
      </button>
      <span>{{ current + 1 }} / {{ steps.length }}</span>
      <input
        type="range"
        min="0"
        :max="duration"
        step="50"
        v-model.number="cursor"
        @input="draw"
        :disabled="recording"
        aria-label="播放进度"
      />
      <button v-if="format" :disabled="recording" @click="exportVideo">
        <Icon name="download" />{{ recording ? "正在录制…" : "导出视频" }}
      </button>
    </footer>
  </section>
</template>
