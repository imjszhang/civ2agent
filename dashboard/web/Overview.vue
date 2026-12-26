<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { sourceStatus, useLive, type WatchSource } from "./live";
import { number, year } from "./model";
import Compass from "./Compass.vue";
import Icon from "./Icon.vue";
import Thumbnail from "./Thumbnail.vue";

defineEmits<{ watch: [port?: number] }>();
const live = useLive();
const now = ref(Date.now());
const timer = setInterval(() => { now.value = Date.now(); }, 1000);
onBeforeUnmount(() => clearInterval(timer));
const matches = computed(() => live.watchSources.filter(s => s.serial));
const others = computed(() => live.watchSources.filter(s => !s.serial));
const needsReview = (s: WatchSource) =>
  (s.state === "offline" && !s.standby) || s.state === "denied" || s.activity === "recovery" || s.activity === "stale";
const alerts = computed(() => live.watchSources.filter(needsReview).length);
const occupied = computed(() => live.watchSources.filter(s => s.owner === "player").length);
const pad = (n: number) => String(n).padStart(2, "0");
function runtime(s: WatchSource) {
  if (!s.started || s.started > now.value) return "—";
  const seconds = Math.floor((now.value - s.started) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(":");
}
function name(s: WatchSource) {
  if (s.slotId) return "实例 " + s.slotId;
  return s.port === 4732 ? "正式单局" : s.port === 4733 ? "测试单局" : "单局";
}
function owner(s: WatchSource) {
  switch (s.owner) {
    case "player": return "自动玩家占用";
    case "mcp": return "MCP 客户端占用";
    case "page": return "网页手动操作";
    case "desktop": return "本机手动操作";
    case null: return "操作权空闲";
    default: return "操作权未知";
  }
}
function status(s: WatchSource) {
  if (s.state === "offline" && s.standby) return "预留待机";
  if (s.activity === "recovery") return "写入暂停，待核对";
  if (s.activity === "stale") return "画面待更新";
  if (s.activity === "dialog") return "等待应答";
  if (s.activity === "working") return "正在执行操作";
  if (s.state === "idle" && s.owner) return "等待对局";
  return sourceStatus[s.state];
}

const changes = ref<{ time: string; port: number; text: string }[]>([]);
// Track observations in this tab only. Never retain old boards, titles, IDs
// or client names in the activity feed after a source leaves.
watch(() => live.watchSources.slice(), (rows, old) => {
  const before = new Map(old.map(s => [s.port, s]));
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  for (const row of rows) {
    const last = before.get(row.port);
    if (!last || last.slotId !== row.slotId) continue;
    let text = "";
    if (row.serial && row.serial !== last.serial) text = "已接入对局";
    else if (needsReview(last) !== needsReview(row) || !row.serial && status(row) !== status(last)) text = status(row);
    else if (last.turn != null && row.turn != null && last.turn !== row.turn) text = "T" + last.turn + " → T" + row.turn;
    else if (row.owner !== last.owner) text = owner(row);
    else if (row.activity === "dialog" && last.activity !== "dialog") text = status(row);
    if (text) changes.value.unshift({ time, port: row.port, text });
  }
  changes.value.length = Math.min(6, changes.value.length);
});
</script>

<template>
  <section class="overview desk paper" aria-label="多局总览">
    <div class="sheet">
      <header class="desk-head">
        <div class="title">
          <h1>多局总览</h1>
          <div v-if="live.connected" class="tally" role="status">
            <span><b>{{ matches.length }}</b> 局在场</span>
            <span><b>{{ occupied }}</b> 自动玩家占用</span>
            <span v-if="alerts" class="bad"><b>{{ alerts }}</b> 待核对</span>
            <span v-else>{{ live.watchSources.length }} 个来源</span>
          </div>
          <p v-else class="bad" role="status">{{ live.state }}</p>
        </div>
        <button class="primary" @click="$emit('watch')"><Icon name="eye" />自动跟随最新对局<Icon name="arrow" /></button>
      </header>
      <div v-if="matches.length" class="boards">
        <article v-for="s in matches" :key="s.port + '/' + s.serial" :aria-label="'来源 ' + s.port">
          <div class="spread signal">
            <div><strong>{{ s.port }}</strong><span>{{ name(s) }}</span></div>
            <b :class="{ bad: needsReview(s), amber: s.activity === 'dialog' || s.state === 'busy' }">{{ status(s) }}</b>
          </div>
          <button class="chart" :aria-label="'查看 ' + s.port + ' 单局地图'" @click="$emit('watch', s.port)">
            <Thumbnail v-if="s.map" :map="s.map" :markers="s.markers" />
            <span v-else>等待已探索地图</span>
            <Compass />
          </button>
          <div class="details">
            <div class="spread">
              <div class="civ">
                <h2 :title="s.civ || s.title">{{ s.civ || s.title || '文明待确认' }}</h2>
                <small v-if="s.civ && s.title && s.title !== s.civ" :title="s.title">{{ s.title }}</small>
                <small v-else>{{ s.map ? "已探索 " + number(s.explored) + " 格" : "地图待更新" }}</small>
              </div>
              <div class="turn">
                <strong>{{ s.turn == null ? '—' : 'T' + s.turn }}</strong>
                <small>{{ year(s.year) }}</small>
              </div>
            </div>
            <div class="stats">
              <span><Icon name="arch" />城市 <b>{{ number(s.cities) }}</b></span>
              <span><Icon name="flag" />单位 <b>{{ number(s.units) }}</b></span>
              <span><Icon name="coin" />国库 <b>{{ number(s.gold) }}</b></span>
            </div>
            <div class="spread foot">
              <div>
                <b>{{ owner(s) }}</b>
                <small><Icon name="clock" :size="14" />本次运行 {{ runtime(s) }}</small>
              </div>
              <button class="secondary" :aria-label="'固定观战 ' + s.port" @click="$emit('watch', s.port)">
                固定观战<Icon name="arrow" :size="16" />
              </button>
            </div>
          </div>
        </article>
      </div>
      <p v-else-if="live.connected" class="empty">等待对局。核实游戏进程和对局身份后，将自动显示地图。</p>
      <div class="lower">
        <section v-if="others.length">
          <h3>{{ matches.length ? "其他来源" : "观战来源" }}</h3>
          <button class="source" v-for="s in others" :key="s.port" @click="$emit('watch', s.port)"
            :aria-label="'固定观战 ' + s.port">
            <b>{{ s.port }}</b>
            <small>{{ name(s) }}</small>
            <span v-if="s.owner">{{ owner(s) }}</span>
            <span class="condition" :class="{ bad: needsReview(s) }">{{ status(s) }}<Icon name="chev" :size="15" /></span>
          </button>
        </section>
        <section>
          <h3>现场动态 <small>本页最近变化</small></h3>
          <p v-if="!changes.length" class="hint">等待回合、操作权或连接状态变化</p>
          <ol v-else>
            <li v-for="(change, i) in changes" :key="i">
              <small>{{ change.time }}</small><b>{{ change.port }}</b><span>{{ change.text }}</span>
            </li>
          </ol>
        </section>
      </div>
      <p class="hint legend">地图仅显示已探索区域，红点标记己方城市。自动玩家按 MCP 客户端自报名称识别，占用表示持有操作权。</p>
    </div>
  </section>
</template>

<style scoped>
.overview .sheet { max-width:1580px; padding:clamp(24px,4vh,52px) clamp(17px,4vw,68px) 42px; gap:24px }
.desk-head { padding-bottom:21px; gap:16px }
.title, .tally, .stats, .signal div, .foot small, .stats span, .condition, li { display:flex; align-items:center }
.title, .tally { gap:clamp(16px,2vw,36px); flex-wrap:wrap }
.tally { font-size:14px; color:var(--muted); gap:18px }
.tally b { color:var(--teal); font-size:19px; margin-right:3px }
.tally .bad b { color:inherit }
.boards { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr)); gap:clamp(14px,1.55vw,24px) }
@media (min-width:900px) {
  article:only-child { display:grid; grid-template-columns:1.2fr 1fr; align-items:center }
  article:only-child .chart { grid-column:1; grid-row:1/3; height:100%; min-height:250px }
  article:only-child .signal { grid-column:2; padding-inline:clamp(14px,1.5vw,25px); border-bottom:1px solid var(--line) }
}
article { min-width:0; background:#fffdf6d9; border:1px solid #cfc7ad; border-radius:9px; overflow:hidden; box-shadow:0 5px 14px #493e2110 }
.signal { min-height:46px; padding:8px 16px; font-size:13px }
.signal div { min-width:0; gap:10px }
.signal strong { letter-spacing:.045em; font-size:15px }
.signal span, .civ h2, .civ small { white-space:nowrap; text-overflow:ellipsis; overflow:hidden }
.signal span { color:var(--muted) }
.signal b { color:var(--teal); white-space:nowrap }
.signal b::before { content:""; display:inline-block; width:6px; height:6px; border-radius:50%; margin:0 7px 2px 0; background:currentColor }
.signal .amber { color:#95601d }
.chart {
  width:100%; position:relative; display:flex; height:clamp(175px,16vw,252px); color:var(--cream); font-size:14px;
  background:var(--grain), linear-gradient(#fff1c70c 1px,transparent 1px) center/34px 34px,
    linear-gradient(90deg,#fff1c70c 1px,transparent 1px) center/34px 34px, radial-gradient(#265657,#10343d);
}
.chart:hover { filter:brightness(1.1) }
.chart:focus-visible { outline-offset:-4px }
.chart .compass { inset:12px 15px auto auto; width:38px; display:block; opacity:.72 }
.details { padding:17px clamp(14px,1.5vw,25px) }
.civ { min-width:0 }
.civ h2 { font-size:clamp(23px,2.05vw,32px); text-wrap:nowrap }
.civ small,.turn small { display:block; margin-top:3px }
.turn { text-align:right; white-space:nowrap }
.turn strong { display:block; font:700 25px/1.3 Georgia,serif; color:var(--red) }
.stats { justify-content:space-between; gap:6px; flex-wrap:wrap; margin:14px 0; padding:12px 0; border-block:1px solid var(--line) }
.stats span, .foot small { gap:5px }
.stats span { color:var(--muted); font-size:13px }
.stats .icon { color:#95703d; width:16px }
.stats b { font-size:16px; color:var(--ink) }
.foot { font-size:14px }
.foot small { margin-top:3px }
.foot .secondary { padding:8px 11px; min-height:40px; font-size:14px }
.lower { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr)); gap:26px }
h3 { border-bottom:1px solid #c4b897; padding:4px 0 12px }
h3 small { margin-left:8px }
.lower .hint { padding:13px 0 }
.source, li { width:100%; justify-content:flex-start; gap:16px; min-height:45px; font-size:14px; border-bottom:1px solid var(--line) }
.source { flex-wrap:wrap; row-gap:2px; padding:6px 0 }
.source:hover { color:var(--teal); background:#4777690c }
.condition { margin-left:auto; gap:12px; color:var(--muted) }
ol { list-style:none; margin:0; padding:0 }
.legend { margin-top:auto }
@media(max-width:1020px) and (min-width:900px) { .boards:has(article:nth-child(3)) { grid-template-columns:repeat(3,minmax(0,1fr)) } }
@media(max-width:760px) {
  .overview .sheet { gap:18px }
  .title { gap:4px; align-items:flex-start; flex-direction:column }
  .desk-head { padding-bottom:16px }
  .tally { font-size:13px; gap:12px }
  .desk-head .primary { font-size:14px; padding:8px 14px; min-height:42px }
  .chart { height:clamp(160px,45vw,232px) }
  .source { gap:8px }
}
</style>
