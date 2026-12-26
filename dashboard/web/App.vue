<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from "vue";
import { useAtlas } from "./atlas";
import { sourceLabel, sourceStatus, useLive } from "./live";
import { spectator, watchPort, watchScope } from "./api";
import Icon from "./Icon.vue";
import Watch from "./Watch.vue";
import Library from "./Library.vue";
import Assets from "./Assets.vue";
import Lab from "./Lab.vue";
import Controls from "./Controls.vue";
import Overview from "./Overview.vue";

const a = useAtlas(),
  live = useLive();
function show(choice?: number | "all") {
  live.watchSource(choice);
  a.watchLive();
}
function browse(page: "games" | "lab") {
  if (live.overview) {
    const rows = live.watchSources;
    const source = rows.find(s => s.state === "live") ?? rows.find(s => ["idle", "busy"].includes(s.state)) ?? rows[0];
    live.watchSource(source?.port);
  }
  a.navigate(page);
}
const nav = [
  { key: "all", text: "多局总览", icon: "layers", click: () => show("all") },
  { key: "map", text: spectator ? "单局观战" : "观战", icon: "map", click: () => show(live.pinnedPort) },
  { key: "games", text: "复盘", icon: "history", click: () => browse("games") },
  { key: "assets", text: "资料库", icon: "scroll", click: () => a.navigate("assets") },
  { key: "lab", text: "对局比较", icon: "trend", click: () => browse("lab") },
] as const;
const visibleNav = computed(() => nav.filter(entry => {
  if (entry.key === "all") return spectator && (live.overview || live.watchSources.length > 1);
  return !spectator || entry.key !== "assets";
}));
const active = computed(() => live.overview ? "all" : a.page === "map" && a.history ? "games" : a.page);
const sample = computed(() => a.page === "map" && a.demo);
const waiting = computed(() => a.atLive && !a.history && !live.present);
if (location.hash === "#demo") void a.open("demo");
const disconnect = live.connect();
function selectSource(event: Event) {
  const choice = (event.target as HTMLSelectElement).value;
  live.watchSource(choice ? Number(choice) : undefined);
  if (a.page === "map") a.watchLive();
}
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
  <header class="mast" :class="{ 'with-sources': spectator && !live.overview && live.watchSources.length > 1 }">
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
      <select v-if="spectator && !live.overview && live.watchSources.length > 1"
        class="source-select" aria-label="选择观战来源" :value="live.pinnedPort ?? ''" @change="selectSource">
        <option value="">自动跟随最新对局</option>
        <option v-for="s in live.watchSources" :key="s.port" :value="s.port">
          {{ sourceLabel(s) }} · {{ sourceStatus[s.state] }}
        </option>
      </select>
      <span v-if="spectator" class="state spectator" :class="{ offline: !live.connected }">
        <i></i>{{ live.session ? watchPort + " · " : "" }}只读观战
        <span v-if="!live.overview || !live.connected" class="demo-label">{{ live.state }}</span>
      </span>
      <button
        v-else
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
      <button v-if="!spectator" class="control-button" title="操作台" aria-label="操作台" @click="a.controls = true">
        <Icon name="controls" :size="21" />
      </button>
    </div>
  </header>
  <main :key="watchScope">
    <Overview v-if="spectator && live.overview" @watch="show" />
    <Watch v-else-if="a.page === 'map'" />
    <Library v-else-if="a.page === 'games'" />
    <Assets v-else-if="a.page === 'assets'" />
    <Lab v-else />
  </main>
  <Controls v-if="!spectator && a.controls" />
  <Transition name="fade"
    ><div v-if="a.notice" class="toast glass" role="status">{{ a.notice }}</div></Transition
  >
</template>
