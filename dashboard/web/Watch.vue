<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Icon from "./Icon.vue";
import MapCanvas from "./MapCanvas.vue";
import Timeline from "./Timeline.vue";
import Journal from "./Journal.vue";
import Film from "./Film.vue";
import { useAtlas } from "./atlas";
import { sourceLabel, sourceStatus, useLive } from "./live";
import { spectator } from "./api";
import { number, year } from "./model";

const a = useAtlas(),
  live = useLive();
const civ = computed(
  () =>
    a.board.civ?.name ||
    a.book?.index.civ ||
    a.book?.index.title ||
    (a.atLive && live.session?.title) ||
    "文明观测台"
);
// Only use an F6 reading from the displayed frame, never a nearby turn
// or an unverified counter in an old ledger.
const progress = computed(() => {
  const { beakers, cost, research } = a.row;
  if (a.board.turn !== a.shown || !research ||
      cost == null || cost <= 0 || beakers == null || beakers < 0 || beakers > cost) return null;
  return (beakers / cost) * 100;
});
const stale = computed(() => a.board.turn != null && a.board.turn !== a.shown);
const openGame = computed(() => a.atLive && !a.history && !a.comparing);
const endpoint = new URL("/mcp", location.origin).href;
const info = computed(() => {
  if (a.error) return a.error;
  if (a.chapter?.warning) return a.chapter.warning;
  if (!openGame.value) return "";
  if (!live.connected) return "连接中断，现场待确认";
  if (live.game.busy || !live.game.fresh) return live.game.reason || "现场待确认";
  if (live.game.dialog) return "等待应答 · " + (live.game.dialog.title || "游戏对话框");
  if (live.game.cityWindow) return "城市窗口 · " + (live.game.cityWindow.name || "等待关闭");
  if (live.game.taxWindow) return "税率窗口已打开";
  if (live.game.notice) return [live.game.notice.title, live.game.notice.text].filter(Boolean).join(" ");
  if (!live.game.inGame) return live.game.reason || "等待游戏连接";
  return "";
});
const sheet = ref(window.innerHeight < 710 ? 37 : 43);
watch(
  () => a.panel,
  () => {
    if (sheet.value < 30) sheet.value = 43;
  }
);
const returnLabel = computed(() =>
  a.source.mode === "record" ? (a.turn === a.latest ? "全部对局" : "回到最新") : a.demo ? "回到 T48" : "回到现场"
);
function returnToLatest() {
  if (a.source.mode === "record" && a.turn === a.latest) a.navigate("games");
  else a.go();
}
let startY = 0,
  initial = 0;
function lift(e: PointerEvent) {
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  startY = e.clientY;
  initial = sheet.value;
}
function slide(e: PointerEvent) {
  if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId))
    sheet.value = Math.min(78, Math.max(12, initial + ((startY - e.clientY) * 100) / window.innerHeight));
}
function hold(e: PointerEvent) {
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  a.comparing = true;
}
</script>

<template>
  <div v-if="openGame && !live.present" class="waiting desk">
    <section class="cover">
      <MapCanvas preview />
      <div class="cover-copy">
        <div class="cover-mark"><Icon name="temple" :size="25" /> CIV2AGENT　/　示例地图</div>
        <h1>文明观测台</h1>
        <button @click="a.open('demo')"><Icon name="map" />查看只读示例 <Icon name="arrow" /></button>
      </div>
    </section>
    <section class="standby paper">
      <div class="eyebrow">观战　/　{{ live.connected ? "已连接游戏主机" : live.state }}</div>
      <h2>{{ live.gateway.command ? "等待游戏画面" : "等待对局" }}</h2>
      <template v-if="spectator">
        <p v-if="live.pinnedPort">已选定 {{ live.pinnedPort }}，核实对局后将显示现场地图。可切换到其他来源。</p>
        <p v-else>确认对局后会自动显示现场地图。多局同时进行时，可以指定观战来源。</p>
        <ul class="sources" aria-label="观战来源">
          <li v-for="s in live.watchSources" :key="s.port">
            <button :aria-pressed="s.port === live.pinnedPort" @click="live.watchSource(s.port)">{{ sourceLabel(s) }}</button>
            <span :class="{ bad: s.state === 'denied' }">{{ sourceStatus[s.state] }}</span>
          </li>
        </ul>
      </template>
      <p v-else-if="live.gateway.command">游戏主机正在执行 {{ live.gateway.command }}。画面就绪后将自动显示。</p>
      <p v-else>请在 MCP 客户端开局或续玩。对局开始后，这里会自动显示现场地图。</p>
      <label v-if="!spectator">MCP 服务地址<input readonly :value="endpoint" @click="($event.target as HTMLInputElement).select()" /></label>
      <p class="hint" v-if="live.connected && !live.gateway.lan">当前仅限主机本机连接。远端客户端需要先在主机上启用局域网访问。</p>
      <p class="hint" v-if="!spectator">自动操作由 MCP 客户端决定。需要手动干预时，打开操作台查看操作权并接管。</p>
      <div class="buttons">
        <button class="primary" @click="a.navigate('games')"><Icon name="history" />历史对局</button>
        <button v-if="!spectator" class="secondary" @click="a.controls = true"><Icon name="controls" />打开操作台</button>
      </div>
    </section>
  </div>
  <div v-else class="watch" :class="{ focused: a.focus || a.film }" :style="{ '--sheet': sheet + '%' }">
    <div class="atlas">
      <section class="viewport" aria-label="文明地图">
        <MapCanvas :key="a.source.id || a.source.mode" />
        <div class="shade"></div>
        <div class="vitals">
          <div class="standard"><Icon name="temple" :size="30" /></div>
          <div class="identity">
            <h1>{{ civ }}</h1>
            <div :key="a.shown">{{ year(a.row.year) }} <b>·</b> 第 {{ a.shown ?? "—" }} 回合</div>
          </div>
          <div class="measures">
            <button @click="a.selectPanel('cities')">
              <Icon name="arch" />{{ number(a.row.cities?.length) }} 城
            </button>
            <span><Icon name="coin" />{{ number(a.row.gold) }} 金</span>
            <span class="science"
              ><Icon name="flask" />
              <span>{{ a.row.research == null ? "研究未显示" : a.row.research || "暂无研究" }}</span>
              <small v-if="progress != null">{{ a.row.beakers }} / {{ a.row.cost }}</small>
              <small v-else-if="a.row.research">进度未知</small>
              <i v-if="progress != null"><b :style="{ width: progress + '%' }"></b></i>
            </span>
          </div>
        </div>
        <div v-if="!a.board.tiles.length && !a.pending" class="nothing">
          <Icon name="map" :size="42" />
          <h2>
            {{
              a.loading || !live.ready
                ? "正在展开地图"
                : openGame && !live.game.inGame
                  ? "等待游戏局面"
                  : "暂无可见地图"
            }}
          </h2>
          <p v-if="!a.loading && live.ready">
            {{
              openGame ? "游戏连接后会自动显示已探索的区域。" : "本回合及此前没有可用地图。可在年表查看局面记录。"
            }}
          </p>
          <button class="primary" v-if="openGame && !spectator" @click="a.controls = true">打开操作台</button>
          <button class="primary" v-else-if="a.error" @click="a.refresh()">重新加载</button>
        </div>
        <button v-if="info" class="map-note glass" :disabled="spectator && openGame" @click="openGame ? (a.controls = true) : a.refresh()">
          {{ info }} <Icon v-if="!spectator || !openGame" name="chev" :size="14" />
        </button>
        <div
          v-if="stale || a.comparing || (openGame && !a.current && a.board.turn != null)"
          class="map-source glass"
        >
          {{ a.comparing ? "对照中 · " : ""
          }}{{ a.board.turn != null ? "地图来自 T" + a.board.turn + " 快照" : "没有地图记录" }}
        </div>
        <button
          v-if="a.previous != null && !a.film"
          class="compare glass"
          :class="{ archive: a.history }"
          :aria-label="'按住对照 T' + a.previous"
          :aria-pressed="a.comparing"
          @pointerdown="hold"
          @pointerup="a.comparing = false"
          @pointercancel="a.comparing = false"
          @lostpointercapture="a.comparing = false"
          @contextmenu.prevent
          @keydown.space.prevent="a.comparing = true"
          @keyup.space="a.comparing = false"
        >
          <Icon name="history" :size="16" /><span>按住空格 · </span>对照 T{{ a.previous
          }}<em>局面</em>
        </button>
        <button v-if="a.history && !a.film" class="origin glass" :aria-label="returnLabel" @click="returnToLatest">
          <span>T{{ a.turn }} · 只读</span><b>{{ returnLabel }}</b
          ><Icon name="arrow" :size="16" />
        </button>
        <span v-else-if="!a.film" class="watermark"
          >{{ a.demo ? "示例地图" : a.current ? (live.game.fresh && live.connected ? "现场" : "现场待确认") : a.source.mode === "live" ? "等待连接" : "复盘" }}　/　{{
            a.board.tiles.length
          }}
          格</span
        >
        <Film v-if="a.film" />
      </section>
      <Timeline v-if="!a.focus && !a.film" />
    </div>
    <aside v-if="!a.focus && !a.film" class="journal">
      <button
        class="grip"
        aria-label="调整信息面板高度"
        @pointerdown="lift"
        @pointermove="slide"
        @keydown.enter.prevent="sheet = sheet > 50 ? 43 : 72"
        @keydown.space.prevent="sheet = sheet > 50 ? 43 : 72"
        @dblclick="sheet = sheet > 50 ? 43 : 72"
      ></button>
      <Journal />
    </aside>
  </div>
</template>
