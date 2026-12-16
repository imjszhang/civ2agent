<script setup lang="ts">
import { computed } from "vue";
import { useAtlas } from "./atlas";
import { same, key, gov, rate, unitText, formatStatus, position, foreignInk, uniqueNamed, cityScale } from "./model";
import { tileText } from "./map/grid";
import Icon from "./Icon.vue";

const a = useAtlas();
const selected = computed(() => (a.panel === "tile" ? a.chosen : undefined));
const here = computed(() => a.board.tiles.find((t) => same(t, selected.value)));
const city = computed(() => a.board.cities.find((c) => same(c, selected.value)));
const foreign = computed(() => a.board.foreignCities.find((c) => same(c, selected.value)));
const local = computed(() => a.row.cities);
const technologies = computed(() => {
  const names = a.board.civ?.tech_names;
  return a.board.turn === a.shown && names?.length === a.row.techs ? names : undefined;
});
const allUnits = computed(() =>
  [...a.board.units, ...a.board.foreignUnits].filter((u) => !selected.value || same(selected.value, u))
);
const past = computed(() =>
  a.rows
    .filter((row) => row.turn <= (a.board.turn ?? 0))
    .flatMap((row) => {
      const c = uniqueNamed(a.board.cities, city.value?.name) && uniqueNamed(row.cities, city.value?.name);
      return c && c.size != null ? [{ t: row.turn, size: c.size }] : [];
    })
);
const trend = computed(() =>
  past.value.filter((_, i, list) => i === list.length - 1 || i % Math.max(1, Math.ceil(list.length / 6)) === 0)
);
const maximum = computed(() => Math.max(1, ...trend.value.map((p) => p.size)));
function find(name?: string) {
  return position(uniqueNamed(local.value, name) && uniqueNamed(a.board.cities, name));
}
</script>

<template>
  <div class="eyebrow">
    {{ selected ? "地图详情" : "文明概况" }}　/　T{{ (selected ? a.board.turn : a.shown) ?? "—" }}
  </div>
  <template v-if="selected">
    <h2>{{ city?.name || foreign?.name || (foreign ? "曾见城市" : here ? tileText(here).split(" · ")[0] : "地图位置") }}</h2>
    <p class="hint">{{ key(selected) }}　{{ here ? tileText(here) : "暂无地形记录" }}</p>
    <dl v-if="city">
      <template v-if="city.index != null">
        <dt>城市编号</dt>
        <dd>#{{ city.index }}</dd>
      </template>
      <dt>城市规模</dt>
      <dd>{{ city.size ?? "—" }}</dd>
      <dt>正在生产</dt>
      <dd>{{ city.building_name || "—" }}</dd>
    </dl>
    <template v-if="city">
      <h3>每回合产出</h3>
      <dl class="yields" v-if="city.output">
        <div><dt>粮食</dt><dd>{{ city.output.food }}</dd></div>
        <div><dt>盾牌</dt><dd>{{ city.output.shields }}</dd></div>
        <div><dt>贸易</dt><dd>{{ city.output.trade }}</dd></div>
      </dl>
      <p v-else class="hint">产出未核实</p>
      <h3>已建设施<small>{{ city.improvement_names?.length ?? "未核实" }}</small></h3>
      <p v-if="city.improvement_names" class="roster">{{ city.improvement_names.join("、") || "暂无设施" }}</p>
    </template>
    <dl v-if="foreign">
      <dt>所属文明</dt>
      <dd><i class="affiliation" :style="{ background: foreignInk(foreign.owner) }"></i>{{ foreign.owner ?? "未知" }}</dd>
      <dt>上次可见规模</dt>
      <dd>{{ foreign.size ?? "—" }}</dd>
    </dl>
    <template v-if="city && trend.length">
      <h3>
        城市沿革<small>最早记录 T{{ past[0].t }}</small>
      </h3>
      <div class="bars">
        <button
          v-for="step in trend"
          :key="step.t"
          @click="a.go(step.t, city?.name)"
          :title="'查看第 ' + step.t + ' 回合'"
        >
          {{ step.size }}<i :style="{ height: (step.size / maximum) * 78 + 'px' }"></i><small>T{{ step.t }}</small>
        </button>
      </div>
    </template>
    <p class="entry" v-if="a.markers.some((p) => same(p, selected)) && !city">
      此处为 Agent 在策略中标记的计划位置。
    </p>
  </template>
  <template v-else>
    <h2>{{ local?.length ?? "—" }} 座城市</h2>
    <p class="hint">
      {{ [a.board.civ?.leader, a.board.civ?.title, gov[a.row.government ?? -1]].filter(Boolean).join(" · ") }}
    </p>
    <div class="census-head"><span>城市</span><span>规模</span><span>正在生产</span></div>
    <button
      class="city-row"
      v-for="(c, i) in local"
      :key="i"
      :disabled="!position(c) && !find(c.name)"
      @click="a.locate(position(c) ?? find(c.name)!)"
    >
      <span><Icon name="arch" />{{ c.name }}</span
      ><b>{{ c.size ?? "—" }}</b
      ><span>{{ c.building || "—" }}<Icon name="chev" :size="14" /></span>
    </button>
    <p class="hint" v-if="a.board.turn != null && a.board.turn !== a.shown">
      名册取自 T{{ a.shown }}。地图定位、城市详情和单位来自 T{{ a.board.turn }} 快照。
    </p>
    <dl>
      <dt>城市规模合计</dt>
      <dd>{{ cityScale(a.row) ?? "—" }}</dd>
      <dt>税收 / 科研 / 奢侈</dt>
      <dd>{{ rate(a.row.tax) }} / {{ rate(a.row.science) }} / {{ rate(a.row.lux) }}</dd>
      <dt>已有科技</dt>
      <dd>{{ a.row.techs ?? "—" }}</dd>
    </dl>
    <details v-if="technologies?.length" class="roster">
      <summary>已掌握的科技</summary>
      <p>{{ technologies.join("、") }}</p>
    </details>
    <p class="hint" v-else-if="a.row.techs && !technologies">本回合的科技名称未核实</p>
    <h3 v-if="a.board.foreignCities.length">已知外国城市</h3>
    <button v-for="c in a.board.foreignCities" :key="key(c)" class="entry wide spread" @click="a.locate(c)">
      <span
        ><i class="affiliation" :style="{ background: foreignInk(c.owner) }"></i>{{ c.name || "曾见城市" }} ·
        {{ c.owner == null ? "归属未知" : "文明 " + c.owner }}</span
      >
      <small>上次可见规模 {{ c.size ?? "—" }}</small
      ><Icon name="pin" :size="14" />
    </button>
  </template>
  <h3>
    单位
    <small
      >{{ a.board.turn != null ? "T" + a.board.turn + " · " : ""
      }}{{ a.board.turn == null ? (a.row.units ?? "—") : allUnits.length }}</small
    >
  </h3>
  <p class="hint" v-if="!allUnits.length">{{ a.board.turn == null ? "本回合没有单位位置记录" : "暂无可见单位" }}</p>
  <button class="unit-row" v-for="(u, i) in allUnits" :key="i" @click="a.locate(u)">
    <span class="spread"
      ><b
        ><i v-if="'civ' in u" class="affiliation" :style="{ background: foreignInk(u.civ) }"></i
        >{{ "index" in u && a.board.activeUnit === u.index ? "▶ " : "" }}{{ u.name }}
        {{ "index" in u ? "#" + u.index : "" }}</b
      >{{ key(u) }}</span
    >
    <small>{{ unitText(u, a.board.moveUnit) }}</small>
  </button>
  <template v-if="!selected">
    <h3>外交</h3>
    <p class="hint" v-if="!a.row.diplomacy?.length">暂无接触记录</p>
    <div class="entry spread" v-for="d in a.row.diplomacy" :key="d.civ">
      <span
        ><i class="affiliation" :style="{ background: foreignInk(d.civ) }"></i>{{ d.name || "文明 " + d.civ }}</span
      ><span>{{ formatStatus(d.status) }}{{ d.embassy ? " · 使馆" : "" }}</span>
    </div>
  </template>
  <button class="link" @click="a.selectPanel('journal')">返回决策手记 <Icon name="arrow" /></button>
</template>
<style scoped>
.pages dl.yields {
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}
.yields div {
  border-top: 1px solid var(--line);
  padding-top: 8px;
}
.yields dd {
  text-align: left;
  font: 600 22px/1.4 Georgia, serif;
  color: var(--teal);
}
.roster {
  font-size: 14px;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.roster summary {
  color: var(--teal);
  cursor: pointer;
}
.affiliation {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  margin-right: 7px;
}
</style>
