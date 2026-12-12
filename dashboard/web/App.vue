<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { useAtlas } from "./atlas";
import { useLive } from "./live";
import Icon from "./Icon.vue";
import Watch from "./Watch.vue";
import Library from "./Library.vue";
import Start from "./Start.vue";
import Rules from "./Rules.vue";
import Lab from "./Lab.vue";
import Controls from "./Controls.vue";

const a = useAtlas(),
  live = useLive();
const nav = [
  { key: "start", text: "开局", icon: "flag", click: () => a.start() },
  { key: "map", text: "观战", icon: "map", click: a.watchLive },
  { key: "games", text: "复盘", icon: "history", click: () => a.navigate("games") },
  { key: "rules", text: "法则", icon: "book", click: () => a.rules() },
  { key: "lab", text: "实验室", icon: "flask", click: () => a.navigate("lab") },
] as const;
const active = computed(() => (a.page === "map" && a.history ? "games" : a.page));
const sample = computed(() => a.page === "map" && a.demo);
const started = live.connect();
let first = true;
watch([() => live.ready, () => live.present], async ([ready, present]) => {
  if (!ready) return;
  if (first) {
    first = false;
    if (location.hash === "#demo") {
      await a.open("demo");
      return;
    }
    if (present) {
      a.watchLive();
      return;
    }
    await live.refreshGames();
    if (a.page !== "map" || live.present) return;
    const latest = live.games[0];
    if (latest) void a.open(latest.active ? "live" : "record", latest.id);
    else void a.open("demo");
  } else if (present && a.page === "map" && a.demo && location.hash !== "#demo") a.watchLive();
});
function keydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    if (a.controls) a.controls = false;
    else if (a.film) a.film = false;
    else if (a.focus) a.focus = false;
    else if (a.page === "map") a.selectPanel("journal");
  }
  if (
    a.page !== "map" ||
    a.controls ||
    a.film ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    (event.target as HTMLElement)?.closest("input, textarea, select, [contenteditable], dialog")
  )
    return;
  if (
    event.code === "Space" &&
    a.previous != null &&
    !(event.target as HTMLElement)?.closest("button:focus-visible,a:focus-visible")
  ) {
    event.preventDefault();
    a.comparing = true;
  }
  if (event.key === "ArrowLeft" && a.index > 0) a.go(a.rows[a.index - 1].turn);
  if (event.key === "ArrowRight" && a.index >= 0 && a.index < a.rows.length - 1) a.go(a.rows[a.index + 1].turn);
}
function release(e?: KeyboardEvent | Event) {
  if (!(e instanceof KeyboardEvent) || e.code === "Space") a.comparing = false;
}
onMounted(() => {
  document.addEventListener("keydown", keydown);
  window.addEventListener("keyup", release);
  window.addEventListener("blur", release);
  window.addEventListener("pagehide", a.leave);
  document.addEventListener("visibilitychange", a.visibility);
});
onBeforeUnmount(() => {
  started();
  document.removeEventListener("keydown", keydown);
  window.removeEventListener("keyup", release);
  window.removeEventListener("blur", release);
  window.removeEventListener("pagehide", a.leave);
  document.removeEventListener("visibilitychange", a.visibility);
});
</script>

<template>
  <header class="mast">
    <div class="brand"><Icon name="temple" :size="31" /><span>civ2agent</span></div>
    <nav aria-label="主导航">
      <button
        v-for="item in nav"
        :key="item.key"
        :aria-current="active === item.key ? 'page' : undefined"
        @click="item.click()"
      >
        <Icon :name="item.icon" />{{ item.text }}
      </button>
    </nav>
    <div class="mast-end">
      <button
        class="state"
        :class="{ offline: !live.connected }"
        @click="a.controls = true"
        aria-label="现场状态与操作"
      >
        <i></i>{{ sample && live.connected && !live.present ? "示例对局" : live.state }}
        <span v-if="sample" class="demo-label">{{ live.present ? "示例 · 只读" : "只读" }}</span>
      </button>
      <button
        v-if="a.page === 'map'"
        class="focus-button"
        @click="a.focus = !a.focus"
        :aria-label="a.focus ? '返回观战台' : '专注地图'"
      >
        <span>{{ a.focus ? "返回观战台" : "专注地图" }}</span
        ><Icon :name="a.focus ? 'shrink' : 'focus'" />
      </button>
      <button class="control-button" title="操作台" aria-label="操作台" @click="a.controls = true">
        <Icon name="controls" :size="21" />
      </button>
    </div>
  </header>
  <main>
    <Watch v-if="a.page === 'map'" />
    <Start v-else-if="a.page === 'start'" />
    <Library v-else-if="a.page === 'games'" />
    <Rules v-else-if="a.page === 'rules'" />
    <Lab v-else />
  </main>
  <Controls v-if="a.controls" />
  <Transition name="fade"
    ><div v-if="a.notice" class="toast glass" role="status">{{ a.notice }}</div></Transition
  >
</template>
