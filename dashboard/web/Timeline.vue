<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { useAtlas } from "./atlas";
import { headline } from "./model";
import Icon from "./Icon.vue";
const a = useAtlas();
const rail = ref<HTMLElement>(),
  width = ref(720);
const observer = new ResizeObserver(([entry]) => {
  width.value = entry.contentRect.width;
});
watch(rail, (el) => {
  observer.disconnect();
  if (el) observer.observe(el);
});
onBeforeUnmount(() => {
  observer.disconnect();
  a.scrubbing = false;
});
const last = computed(() => a.rows.length - 1);
const at = computed(() => Math.max(0, a.comparing ? a.rows.findIndex((r) => r.turn === a.shown) : a.index));
const pct = (i: number) => (last.value > 0 ? (i / last.value) * 100 : 50);
const ticks = computed(() => {
  const step = width.value < 320 ? 75 : width.value < 575 ? 94 : width.value < 880 ? 118 : 134;
  const n = Math.min(a.rows.length, Math.max(2, Math.min(9, 1 + Math.floor(width.value / step))));
  if (!n) return [];
  const result = Array.from({ length: n }, (_, i) => Math.round((last.value * i) / Math.max(n - 1, 1)));
  if (!result.includes(at.value)) {
    const nearest = result.reduce((best, i) => (Math.abs(i - at.value) < Math.abs(best - at.value) ? i : best));
    result[result.indexOf(nearest)] = at.value;
  }
  return result.filter(
    (i) => i === at.value || (Math.abs(i - at.value) / Math.max(1, last.value)) * width.value >= step - 5
  );
});
function scrub(e: Event) {
  a.go(a.rows[Number((e.target as HTMLInputElement).value)].turn);
}
let pointer: number | undefined;
let down = 0,
  moved = false;
function pick(e: PointerEvent) {
  if (!rail.value) return;
  const box = rail.value.getBoundingClientRect();
  const index = Math.min(last.value, Math.max(0, Math.round(((e.clientX - box.left) / box.width) * last.value)));
  const turn = a.rows[index]?.turn;
  if (turn != null && turn !== a.turn) a.go(turn);
}
function begin(e: PointerEvent) {
  if (e.button !== 0 || pointer != null) return;
  pointer = e.pointerId;
  down = e.clientX;
  moved = false;
  if (!(e.target as Element)?.closest("button")) {
    rail.value?.setPointerCapture(pointer);
    pick(e);
  }
}
function slide(e: PointerEvent) {
  if (e.pointerId !== pointer || (!moved && Math.abs(e.clientX - down) < 4)) return;
  moved = true;
  a.scrubbing = true;
  rail.value?.setPointerCapture(e.pointerId);
  pick(e);
}
function end(e: PointerEvent) {
  if (e.pointerId === pointer) {
    pointer = undefined;
    a.scrubbing = false;
  }
}
</script>
<template>
  <section class="timeline" aria-label="文明年表">
    <div class="timeline-title">
      <h2>文明年表</h2>
      <button v-if="a.book && a.book.frames.length > 1" @click="a.film = true">
        <Icon name="film" :size="15" />播放纪事
      </button>
      <small v-else>回合记录</small>
    </div>
    <div
      v-if="a.rows.length"
      class="rail"
      ref="rail"
      @pointerdown="begin"
      @pointermove="slide"
      @pointerup="end"
      @pointercancel="end"
      @lostpointercapture="end"
    >
      <div class="track" :style="{ '--at': pct(at) + '%' }"></div>
      <input
        v-if="last > 0"
        type="range"
        :value="at"
        :max="last"
        min="0"
        step="1"
        aria-label="选择回合"
        :aria-valuetext="'第 ' + a.shown + ' 回合'"
        @input="scrub"
      />
      <button
        class="tick"
        v-for="i in ticks"
        :key="a.rows[i].turn"
        :class="{ selected: i === at }"
        :style="{ left: pct(i) + '%' }"
        :aria-label="'第 ' + a.rows[i].turn + ' 回合'"
        :aria-pressed="i === at"
        @click="(!moved || !$event.detail) && a.go(a.rows[i].turn)"
      >
        <span
          >T{{ a.rows[i].turn
          }}{{ i === last && a.source.mode !== "record" ? (a.demo ? " · 示例" : " · 现场") : "" }}</span
        ><i></i>
        <small>{{ headline(a.rows, i) }}</small>
      </button>
    </div>
    <small v-else class="rail">存盘后可查看历史回合</small>
  </section>
</template>
