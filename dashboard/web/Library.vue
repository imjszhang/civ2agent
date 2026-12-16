<script setup lang="ts">
import { computed, ref } from "vue";
import { useLive } from "./live";
import { useAtlas } from "./atlas";
import { api, message } from "./api";
import { year, formatStatus } from "./model";
import Icon from "./Icon.vue";
const a = useAtlas(),
  live = useLive();
const upload = ref<HTMLInputElement>(),
  error = ref(""),
  busy = ref(false),
  query = ref("");
const matches = computed(() =>
  live.games
    .map((g) =>
      g.id === live.session?.id && live.game.inGame && live.game.turn != null
        ? { ...g, turn: live.game.turn, year: live.game.year ?? g.year, civ: live.game.civ?.name ?? g.civ }
        : g
    )
    .filter((g) => [g.title, g.id, g.civ].join(" ").toLowerCase().includes(query.value.trim().toLowerCase()))
);
async function importPack() {
  const file = upload.value?.files?.[0];
  if (!file) return;
  busy.value = true;
  error.value = "";
  try {
    const result = await api<{ id: string }>("/pack", file);
    await live.refreshGames();
    a.toast("已导入 " + result.id);
    query.value = "";
  } catch (e) {
    error.value = message(e);
  } finally {
    busy.value = false;
    if (upload.value) upload.value.value = "";
  }
}
</script>
<template>
  <div class="desk paper">
    <section class="sheet">
      <header class="desk-head">
        <div>
          <div class="eyebrow">复盘　/　共 {{ live.games.length }} 局</div>
          <h1>文明档案</h1>
        </div>
        <div class="buttons">
          <input
            ref="upload"
            hidden
            type="file"
            aria-label="复盘包"
            accept=".zip,application/zip"
            @change="importPack"
          />
          <button class="secondary" :disabled="busy" @click="upload?.click()">
            <Icon name="upload" />{{ busy ? "正在导入" : "导入复盘包" }}
          </button>
          <button v-if="live.present" class="primary" @click="a.watchLive()">
            <Icon name="map" />回到现场
          </button>
        </div>
      </header>
      <div class="spread filters">
        <input type="search" aria-label="搜索对局" placeholder="搜索对局名称、文明或编号" v-model="query" />
        <button class="link" @click="live.refreshGames()"><Icon name="refresh" :size="16" />刷新</button>
      </div>
      <p class="bad" role="alert" v-if="error || live.gamesError">{{ error || live.gamesError }}</p>
      <div v-if="!matches.length" class="blank">
        <Icon name="history" :size="38" />
        <h2>{{ query ? "没有匹配的记录" : "还没有对局记录" }}</h2>
        <p>{{ query ? "试试其他文明或编号。" : "通过 MCP 客户端开局，或导入 ZIP 复盘包，查看回合与历史地图。" }}</p>
        <button v-if="!query" class="link" @click="a.open('demo', '', 40)">
          回看示例中的东进计划 <Icon name="arrow" />
        </button>
      </div>
      <article class="record" v-for="g in matches" :key="g.id">
        <button class="record-title" @click="a.open('record', g.id)">
          <i><Icon name="temple" :size="24" /></i>
          <div>
            <h3>{{ g.title || g.id }}</h3>
            <small>{{ g.id }}</small>
          </div>
        </button>
        <div>
          <b>{{ g.civ || "文明未定" }}</b
          ><small>{{ g.review_only ? "仅复盘" : g.active ? "现场" : formatStatus(g.status) }}</small>
        </div>
        <div>
          <b>T{{ g.turn ?? "—" }}</b
          ><small>{{ year(g.year) }}</small>
        </div>
        <div class="buttons">
          <button class="link" @click="a.open('record', g.id)">复盘</button>
          <button v-if="g.turn_records !== 2" class="link" @click="a.rules({ id: g.id, mode: g.active ? 'live' : 'record' })">法则</button>
          <a class="link" :href="'/pack/' + encodeURIComponent(g.id) + '?mode=review'" download>分享包</a>
          <a
            v-if="!g.review_only"
            class="link"
            :href="'/pack/' + encodeURIComponent(g.id)"
            download
            :aria-label="'下载 ' + g.id"
            title="下载完整对局包"
            ><Icon name="download"
          /></a>
        </div>
      </article>
      <button v-if="live.games.length" class="link" @click="a.open('demo')">
        查看只读示例 <Icon name="arrow" :size="15" />
      </button>
    </section>
  </div>
</template>
