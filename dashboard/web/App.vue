<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from "vue";
import { useAtlas } from "./atlas";
import { useLive } from "./live";
import Icon from "./Icon.vue";
import Watch from "./Watch.vue";
import Library from "./Library.vue";
import Rules from "./Rules.vue";
import Assets from "./Assets.vue";
import Lab from "./Lab.vue";
import Controls from "./Controls.vue";

const a = useAtlas(),
  live = useLive();
const nav = [
  { key: "map", text: "观战", icon: "map", click: a.watchLive },
  { key: "games", text: "复盘", icon: "history", click: () => a.navigate("games") },
  { key: "assets", text: "资料库", icon: "scroll", click: () => a.navigate("assets") },
  { key: "rules", text: "法则", icon: "book", click: () => a.rules() },
  { key: "lab", text: "对局比较", icon: "trend", click: () => a.navigate("lab") },
] as const;
const visibleNav = computed(() =>
  live.session?.turn_records === 2 || a.book?.index.turn_records === 2 ? nav.filter(item => item.key !== "rules") : nav
);
const active = computed(() => (a.page === "map" && a.history ? "games" : a.page));
const sample = computed(() => a.page === "map" && a.demo);
const waiting = computed(() => a.atLive && !a.history && !live.present);
if (location.hash === "#demo") void a.open("demo");
const disconnect = live.connect();
function keydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    if (a.controls) a.controls = false;
    else if (a.film) a.film = false;
    else if (a.focus) a.focus = false;
    else if (a.page === "map") a.selectPanel("journal");
  }
  if (
    a.page !== "map" ||
    waiting.value ||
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
  disconnect();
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
        v-for="item in visibleNav"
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
        :class="{ offline: !live.connected || live.gateway.recovery_required }"
        @click="a.controls = true"
        aria-label="现场状态与操作"
      >
        <i></i>{{ live.state }}
        <span v-if="sample" class="demo-label">示例 · 只读</span>
      </button>
      <button
        v-if="a.page === 'map' && !waiting"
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
    <Library v-else-if="a.page === 'games'" />
    <Rules v-else-if="a.page === 'rules'" />
    <Assets v-else-if="a.page === 'assets'" />
    <Lab v-else />
  </main>
  <Controls v-if="a.controls" />
  <Transition name="fade"
    ><div v-if="a.notice" class="toast glass" role="status">{{ a.notice }}</div></Transition
  >
</template>
