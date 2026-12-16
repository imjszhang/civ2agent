<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useAtlas, type Panel } from "./atlas";
import { type Change, uniqueNamed } from "./model";
import Icon from "./Icon.vue";
import Census from "./Census.vue";
import Run from "./Run.vue";

const a = useAtlas();
const tabs: [Panel, string][] = [
  ["journal", "游戏纪事"],
  ["cities", "城市"],
  ["run", "运行记录"],
];
const tab = computed(() => (a.panel === "tile" ? "cities" : a.panel === "run" ? "run" : "journal"));
const scroll = ref<HTMLElement>(),
  expanded = ref(false);
const headline = computed(
  () =>
    (a.shown == null
      ? "等待启程"
      : a.shown <= 1
        ? "文明启程"
        : a.previous != null && !a.comparing && a.deltas.length
          ? a.deltas[0].title
          : "第 " + a.shown + " 回合的局面")
);
const overview = computed(() => {
  if (!a.comparing && a.previous != null) return a.deltas;
  const facts: Change[] = [];
  if (a.board.turn === a.shown && a.board.tiles.length)
    facts.push({ title: "已探索区域", value: a.board.tiles.length + " 格", icon: "map" });
  if (a.row.cities) facts.push({ title: "己方城市", value: a.row.cities.length + " 座", icon: "arch" });
  if (a.row.units != null) facts.push({ title: "己方单位", value: String(a.row.units), icon: "shield" });
  return [...facts, ...a.deltas];
});
const hasSite = (c: Change) =>
  a.board.turn === a.shown && c.city && uniqueNamed(a.board.cities, c.city);
function locate(c: Change) {
  const city = hasSite(c);
  if (city) a.locate(city);
  else a.selectPanel("cities");
}
watch([() => a.panel, () => a.turn, () => a.source], async () => {
  expanded.value = false;
  await nextTick();
  if (scroll.value) scroll.value.scrollTop = 0;
});
const firstSeen = computed(() => a.recap.filter((c) => c.kind === "cityAdded").length);
const techs = computed(() =>
  a.recap.filter((c) => c.kind === "technology").reduce((n, c) => n + (c.count ?? 0), 0)
);
const contacts = computed(() => a.recap.filter((c) => c.kind === "contact").length);
function articleLabel() {
  if (a.demo) return a.history || a.comparing ? "示例复盘" : "示例纪事";
  if (a.comparing || a.history) return "只读复盘";
  return a.current || a.shown == null ? "现场纪事" : "存盘记录";
}
</script>

<template>
  <div class="tabs" aria-label="观测信息">
    <button
      v-for="[k, label] in tabs"
      :key="k"
      :class="{ active: tab === k }"
      :aria-pressed="tab === k"
      @click="a.selectPanel(k)"
    >
      {{ label }}
    </button>
  </div>
  <div class="pages" ref="scroll">
    <button
      v-if="!['journal', 'cities', 'run'].includes(a.panel)"
      class="link return"
      @click="a.selectPanel(a.panel === 'tile' ? 'cities' : 'journal')"
    >
      <Icon name="back" :size="16" />返回{{ a.panel === "tile" ? "城市名册" : "游戏纪事" }}
    </button>
    <template v-if="a.panel === 'journal'">
      <button v-if="a.recap.length" class="recap" @click="a.selectPanel('recap')">
        <Icon name="history" />离开的 {{ a.latest! - a.beforeVisit! }} 回合 · 查看变化<Icon
          name="chev"
          :size="16"
        />
      </button>
      <article class="story">
        <div class="eyebrow">
          <template v-if="a.shown != null">第 {{ a.shown }} 回合　/　</template>
          {{ articleLabel() }}
        </div>
        <h2>{{ headline }}</h2>
        <p class="excerpt" v-if="a.shown != null && a.row.year != null">
          {{ a.row.year < 0 ? "公元前" : "公元" }} {{ Math.abs(a.row.year) }} 年
          <template v-if="a.row.gold != null">　·　国库 {{ a.row.gold }} 金</template>
        </p>
      </article>
      <div class="changes">
        <h3>
          {{ a.previous != null && !a.comparing ? "局面变化" : "局面摘要" }}
          <small v-if="a.shown != null"
            >{{ a.previous != null && !a.comparing ? "T" + a.previous + " → " : "" }}T{{ a.shown }}</small
          >
        </h3>
        <p v-if="!overview.length" class="hint">
          {{ a.shown == null ? "有局面记录时会在这里显示。" : "没有可确认的变化。" }}
        </p>
        <button
          v-for="(c, i) in overview.slice(0, expanded ? overview.length : 3)"
          :key="i"
          class="change"
          @click="locate(c)"
        >
          <i><Icon :name="c.icon" :size="17" /></i><span>{{ c.title }}</span
          ><b>{{ c.value }}</b>
          <Icon v-if="hasSite(c)" name="pin" :size="15" />
        </button>
        <button class="link more" v-if="overview.length > 3" @click="expanded = !expanded">
          {{
            expanded
              ? "收起"
              : "全部 " + overview.length + (a.previous != null && !a.comparing ? " 项变化" : " 项记录")
          }}<Icon name="chev" :size="14" />
        </button>
      </div>
    </template>
    <template v-else-if="a.panel === 'recap'">
      <div class="eyebrow">T{{ a.beforeVisit }} → T{{ a.latest }}　/　存盘记录</div>
      <h2>在你离开的这段时间</h2>
      <p>新增城市 {{ firstSeen }} 座，初次接触 {{ contacts }} 个文明，掌握新科技 {{ techs }} 项。</p>
      <button
        class="link"
        @click="
          a.markRead();
          a.selectPanel('journal');
        "
      >
        标为已读 <Icon name="check" />
      </button>
      <button v-for="(c, i) in a.recap" :key="i" class="change" @click="a.go(c.turn, c.city)">
        <i><Icon :name="c.icon" :size="15" /></i><span>T{{ c.turn }} · {{ c.title }}</span
        ><b>{{ c.value }}</b
        ><Icon name="chev" :size="14" />
      </button>
    </template>
    <Run v-else-if="a.panel === 'run'" />
    <Census v-else />
  </div>
</template>
