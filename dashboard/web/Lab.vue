<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useLive } from "./live";
import { useAtlas } from "./atlas";
import { loadBook, message } from "./api";
import { type Book, type Row, difficulties, number, cityScale, sizes } from "./model";
import { demoBook } from "./demo";
import Icon from "./Icon.vue";

const a = useAtlas(),
  live = useLive();
const colors = ["#156d64", "#ae4529", "#a4782c", "#5e5781"];
const measures = {
  gold: { title: "国库", get: (r: Row) => r.gold },
  cities: { title: "城市", get: (r: Row) => r.cities?.length },
  people: { title: "城市规模合计", get: cityScale },
  techs: { title: "科技", get: (r: Row) => r.techs },
  units: { title: "单位", get: (r: Row) => r.units },
};
const metric = ref<keyof typeof measures>("cities");
const selected = ref<string[]>([]),
  series = shallowRef<Book[]>([]),
  loading = ref(false),
  error = ref("");
const example = computed(() => !live.games.length && !live.gamesError);
const hover = ref<number>(),
  pinned = ref<number>();
const xMax = computed(() => Math.max(1, ...series.value.map((b) => b.rows.at(-1)?.turn ?? 0)));
let ticket = 0;
watch(
  () => live.games,
  (list) => {
    if (list.length && !selected.value.length) selected.value = list.slice(0, 2).map((g) => g.id);
  },
  { immediate: true }
);
async function compare(changed?: (string | undefined)[]) {
  const id = ++ticket;
  if (!changed) {
    error.value = "";
    loading.value = true;
    hover.value = pinned.value = undefined;
  }
  const previous = new Map(series.value.map((book) => [book.index.id, book]));
  const results = await Promise.allSettled(
    selected.value.map((game) => {
      const cached = previous.get(game);
      if (cached && changed && !changed.includes(game)) return cached;
      return loadBook(game, cached);
    })
  );
  if (id !== ticket) return;
  series.value = example.value
    ? [demoBook()]
    : results.flatMap((r, i) => (r.status === "fulfilled" ? [r.value] : previous.get(selected.value[i]) || []));
  const failed = results.find((r) => r.status === "rejected");
  error.value = failed?.status === "rejected" ? message(failed.reason) : "";
  loading.value = false;
}
watch([selected, example], () => void compare(), { immediate: true, deep: true });
watch([() => live.session?.id, () => live.revision], ([active], [previous]) => {
  // Refresh the active and just-finished games without moving the pinned cursor.
  if (selected.value.some((id) => id === active || id === previous)) void compare([active, previous]);
});
const stats = computed(() =>
  series.value.map((b, i) => {
    const { runs, title, id, rule, guide, spec } = b.index;
    const models = [...new Set(runs.map((r) => r.model).filter(Boolean))];
    const agents = [...new Set(runs.map((r) => r.target || r.adapter).filter(Boolean))];
    const last = b.rows.at(-1),
      withUsage = runs.filter((r) => r.usage?.total != null);
    const tokens = withUsage.reduce((s, r) => s + r.usage!.total, 0);
    const turns = withUsage.every(
      (r) => r.turn_before != null && r.turn_after != null && r.turn_after >= r.turn_before
    )
      ? withUsage.reduce((s, r) => s + r.turn_after! - r.turn_before!, 0)
      : 0;
    const mapSize = spec?.map_size as keyof typeof sizes;
    return {
      id,
      title: title || id,
      color: colors[i],
      models: models.join("、") || "—",
      agents: agents.join("、"),
      civ: b.index.civ || spec?.tribe,
      size: sizes[mapSize],
      rule: rule || "无",
      guide: guide || "无",
      difficulty: difficulties[spec?.difficulty as keyof typeof difficulties] || spec?.difficulty || "—",
      last,
      tokens: withUsage.length ? number(tokens) : "—",
      perTurn: turns ? number(Math.round(tokens / turns)) : "—",
      usage: withUsage.length + "/" + runs.length,
      done: runs.filter((r) => r.status === "completed").length + "/" + runs.length,
    };
  })
);
const values = computed(() =>
  series.value.map((b) =>
    b.rows.flatMap((r) => {
      const v = measures[metric.value].get(r);
      return v != null && Number.isFinite(v) ? [{ t: r.turn, v }] : [];
    })
  )
);
const yMax = computed(
  () => Math.ceil(Math.max(1, ...values.value.flatMap((list) => list.map((p) => p.v))) / 4) * 4
);
const chart = ref<SVGSVGElement>(),
  width = ref(1000);
const observer = new ResizeObserver(([entry]) => {
  width.value = Math.max(225, Math.round(entry.contentRect.width));
});
watch(chart, (el) => {
  observer.disconnect();
  if (el) observer.observe(el);
});
onBeforeUnmount(() => observer.disconnect());
const axis = computed(() => ({
  left: Math.max(36, number(yMax.value).length * 8 + 12),
  right: width.value - 22,
  top: 20,
  bottom: width.value < 600 ? 176 : 245,
}));
const plotX = (turn: number) => axis.value.left + (turn / xMax.value) * (axis.value.right - axis.value.left);
const plotY = (value: number) => axis.value.bottom - ((axis.value.bottom - axis.value.top) * value) / yMax.value;
const points = computed(() =>
  values.value.map((list) => list.map(({ t, v }) => [plotX(t), plotY(v)].join(",")).join(" "))
);
const nearest = computed(() =>
  values.value.map((list) =>
    list.reduce<(typeof list)[number] | undefined>(
      (prev, pt) =>
        !prev || Math.abs((hover.value ?? xMax.value) - pt.t) <= Math.abs((hover.value ?? xMax.value) - prev.t)
          ? pt
          : prev,
      undefined
    )
  )
);
function inspect(e: PointerEvent) {
  const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
  const { left, right } = axis.value;
  hover.value = Math.max(
    0,
    Math.min(
      xMax.value,
      Math.round(((((e.clientX - box.left) / box.width) * width.value - left) / (right - left)) * xMax.value)
    )
  );
}
function pin() {
  if (pinned.value === hover.value) hover.value = pinned.value = undefined;
  else pinned.value = hover.value;
}
function step(amount: number) {
  hover.value = pinned.value = Math.min(xMax.value, Math.max(0, (hover.value ?? xMax.value) + amount));
}
</script>
<template>
  <div class="desk paper">
    <section class="sheet lab">
      <header class="desk-head">
        <div>
          <div class="eyebrow">复盘　/　最多四局</div>
          <h1>对局比较</h1>
        </div>
        <button class="secondary" @click="a.navigate('games')"><Icon name="history" />文明档案</button>
      </header>
      <p class="bad" role="alert" v-if="error || live.gamesError">{{ error || live.gamesError }}</p>
      <p v-if="example" class="hint">只读示例 · 暂无真实对局。可在文明档案中导入复盘包进行比较。</p>
      <div v-else class="options">
        <label v-for="g in live.games" :key="g.id">
          <input
            type="checkbox"
            v-model="selected"
            :value="g.id"
            :disabled="selected.length >= 4 && !selected.includes(g.id)"
          />
          {{ g.title || g.id }} <small>{{ g.id }}</small>
        </label>
      </div>
      <p class="hint" v-if="loading">读取对局记录…</p>
      <div class="blank" v-else-if="!series.length">
        <h2>选择要比较的对局</h2>
        <p>可同时选择一至四局。</p>
      </div>
      <template v-else>
        <div class="plot">
          <div class="spread">
            <h3>文明发展</h3>
            <button v-if="pinned != null" class="link" @click="pinned = hover = undefined">
              固定 T{{ pinned }} <Icon name="cross" :size="13" />
            </button>
            <div class="switches">
              <button v-for="(m, k) in measures" :key="k" :class="{ active: metric === k }" @click="metric = k">
                {{ m.title }}
              </button>
            </div>
          </div>
          <svg
            v-if="values.some((v) => v.length)"
            ref="chart"
            role="slider"
            tabindex="0"
            :aria-valuemin="0"
            :aria-valuemax="xMax"
            :aria-valuenow="hover ?? xMax"
            :aria-label="measures[metric].title + '变化趋势，点击固定回合，左右键调整'"
            :viewBox="'0 0 ' + width + ' ' + (axis.bottom + 32)"
            @keydown.left.prevent="step(-1)"
            @keydown.right.prevent="step(1)"
            @pointermove="inspect"
            @pointerdown="inspect"
            @click="pin"
            @pointerleave="hover = pinned"
          >
            <defs>
              <linearGradient id="volume" x2="0" y2="1">
                <stop stop-color="#188373" stop-opacity=".21" />
                <stop offset="1" stop-color="#188373" stop-opacity=".015" />
              </linearGradient>
            </defs>
            <g v-for="i in [0, 1, 2, 3, 4]" :key="i">
              <line
                :x1="axis.left"
                :x2="axis.right"
                :y1="plotY((yMax * i) / 4)"
                :y2="plotY((yMax * i) / 4)"
                stroke="#e1dac7"
              />
              <text :x="axis.left - 9" :y="plotY((yMax * i) / 4) + 4" text-anchor="end">
                {{ number((yMax * i) / 4) }}
              </text>
              <text
                :x="plotX((xMax * i) / 4)"
                :y="axis.bottom + 25"
                text-anchor="middle"
                v-if="xMax >= 4 || i === 0 || i === 4"
              >
                T{{ Math.round((xMax * i) / 4) }}
              </text>
            </g>
            <polygon
              v-if="points.length === 1 && values[0].length > 1"
              fill="url(#volume)"
              :points="
                [
                  plotX(values[0][0].t) + ',' + axis.bottom,
                  points[0],
                  plotX(values[0].at(-1)!.t) + ',' + axis.bottom,
                ].join(' ')
              "
            />
            <polyline
              v-for="(line, i) in points"
              :key="i"
              fill="none"
              :points="line"
              :stroke="colors[i]"
              stroke-width="2.5"
              stroke-linejoin="round"
            />
            <g v-for="(points, i) in values" :key="i">
              <template v-if="points.length < 22">
                <circle
                  v-for="p in points"
                  :key="p.t"
                  :cx="plotX(p.t)"
                  :cy="plotY(p.v)"
                  r="3.4"
                  :fill="colors[i]"
                />
              </template>
            </g>
            <line
              v-if="hover != null"
              :x1="plotX(hover)"
              :x2="plotX(hover)"
              :y1="axis.top"
              :y2="axis.bottom"
              stroke="#80724a"
              stroke-dasharray="3 4"
            />
            <template v-for="(p, i) in nearest" :key="i">
              <circle
                v-if="p"
                :cx="plotX(p.t)"
                :cy="plotY(p.v)"
                r="6"
                :fill="colors[i]"
                stroke="#fff7da"
                stroke-width="2"
              />
            </template>
          </svg>
          <p class="hint" v-else>所选对局尚未记录这个指标。</p>
          <div class="legend">
            <button
              v-for="(s, i) in stats"
              :key="s.id"
              :style="{ color: s.color }"
              @click="a.open(example ? 'demo' : 'record', s.id, nearest[i]?.t)"
            >
              <i></i> {{ s.title }} <b v-if="nearest[i]">T{{ nearest[i]?.t }} · {{ number(nearest[i]?.v) }}</b
              ><Icon name="chev" :size="14" />
            </button>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>对局</th>
                <th>分段模型 / Agent</th>
                <th>文明 / 难度</th>
                <th>法则 / 攻略</th>
                <th>末次回合</th>
                <th>完成分段</th>
                <th>Token</th>
                <th>每回合</th>
                <th>用量覆盖</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in stats" :key="s.id">
                <td>
                  <button
                    class="link"
                    :style="{ color: s.color }"
                    @click="a.open(example ? 'demo' : 'record', s.id)"
                  >
                    {{ s.title }}
                  </button>
                </td>
                <td>
                  {{ s.models }}<small v-if="s.agents">{{ s.agents }}</small>
                </td>
                <td>
                  {{ s.civ || "—" }} · {{ s.difficulty }}<small v-if="s.size">{{ s.size }}地图</small>
                </td>
                <td>{{ s.rule }} / {{ s.guide }}</td>
                <td>{{ number(s.last?.turn) }}</td>
                <td>{{ s.done }}</td>
                <td>{{ s.tokens }}</td>
                <td>{{ s.perTurn }}</td>
                <td>{{ s.usage }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="hint">
          点击曲线固定回合，点图例跳到该局最近的记录。用量按已上报的分段合计，每回合用量按这些分段的回合增量计算。曲线连接已记录的观测点。多模型接力和随机开局会影响可比性。
        </p>
      </template>
    </section>
  </div>
</template>
