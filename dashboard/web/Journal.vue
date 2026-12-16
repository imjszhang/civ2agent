<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useAtlas, type Panel } from "./atlas";
import { assessChecks, evidence, goalPoint, goalState, type Goal } from "./strategy";
import { type Change, uniqueNamed } from "./model";
import { demoRules } from "./demo";
import { read, message } from "./api";
import Icon from "./Icon.vue";
import Census from "./Census.vue";
import Run from "./Run.vue";

const a = useAtlas();
const gameOnly = computed(() => a.book?.index.turn_records === 2);
const tabs: [Panel, string][] = [
  ["journal", "决策手记"],
  ["cities", "城市"],
  ["run", "运行记录"],
];
const tab = computed(() => (a.panel === "tile" ? "cities" : a.panel === "run" ? "run" : "journal"));
const scroll = ref<HTMLElement>(),
  expanded = ref(false);
const activeGoal = computed(() => a.strategy.goals[0]);
const excerpt = computed(
  () =>
    gameOnly.value ? "本局仅展示游戏现场与回合变化。" : a.strategy.plan ||
    (a.strategy.raw
      ? "未识别本回合做法，可查看策略原文。"
      : a.atLive && !a.history
        ? a.shown == null
          ? "对局开始后，这里会显示局面变化和已记录的策略。"
          : "尚无本回合的策略记录。"
        : "本回合没有策略存档。以下内容来自可见局面。")
);
const headline = computed(
  () =>
    a.strategy.title ||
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
const checks = computed(() => assessChecks(a.strategy.checks));
const outcomes = computed(() =>
  a.priorStrategy.goals.map((goal) => ({
    goal,
    observed: evidence(goal, a.row, a.board),
    continued: a.strategy.goals.some((n) => n.text === goal.text),
  }))
);
const location = (goal: Goal) =>
  a.board.turn === a.shown ? goalPoint(goal.text, a.board.cities, a.board.tiles) : undefined;
const hasSite = (c: Change) =>
  a.board.turn === a.shown && c.city && uniqueNamed(a.board.cities, c.city);
const details = ref(""),
  detailTitle = ref("");
let request = 0;
async function documentPart(part: "notes" | "rule" | "brief") {
  a.selectPanel("source");
  const id = ++request;
  detailTitle.value = { notes: "对局笔记", rule: "法则全文", brief: "开局简报" }[part];
  details.value = "正在读取…";
  try {
    const data = await read<Record<string, string>>(a.source.id, part);
    if (request === id) details.value = data[part] + (data.truncated ? "\n…正文过长，已截取前段" : "");
  } catch (e) {
    if (id === request) details.value = message(e);
  }
}
function currentText() {
  request++;
  details.value = a.book?.current || "";
  detailTitle.value = "最新策略原文";
  a.selectPanel("source");
}
function original() {
  request++;
  details.value = a.strategy.raw;
  detailTitle.value = "策略原文";
  a.selectPanel("source");
}
function priorText() {
  request++;
  details.value = a.priorStrategy.raw;
  detailTitle.value = "T" + a.previous + " 策略原文";
  a.selectPanel("source");
}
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
const previousText = computed(() => (a.priorStrategy.goals.length ? "计划" : "局面"));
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
      {{ gameOnly && k === "journal" ? "游戏纪事" : label }}
    </button>
  </div>
  <div class="pages" ref="scroll">
    <button
      v-if="!['journal', 'cities', 'run'].includes(a.panel)"
      class="link return"
      @click="a.selectPanel(a.panel === 'tile' ? 'cities' : 'journal')"
    >
      <Icon name="back" :size="16" />返回{{ a.panel === "tile" ? "城市名册" : "决策手记" }}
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
          {{ articleLabel() }}{{ a.strategy.title ? "　·　Agent 自述" : "" }}
        </div>
        <h2>{{ headline }}</h2>
        <p v-if="a.strategy.plan && !a.strategy.title" class="sub">Agent 计划</p>
        <p class="excerpt">{{ excerpt }}</p>
        <button
          v-if="a.strategy.raw && (!a.strategy.plan || a.strategy.plan.length > 95)"
          class="link"
          @click="original"
        >
          查看策略原文 <Icon name="chev" :size="14" />
        </button>
        <button v-if="activeGoal" class="goal-card" @click="a.selectPanel('goals')">
          <span
            ><Icon name="flag" :size="16" />{{ activeGoal.horizon }}目标
            <b>{{ goalState(activeGoal, a.shown!) }}</b></span
          >
          <strong>{{ activeGoal.text }}</strong>
          <span
            ><small>{{ activeGoal.due != null ? "期限  T" + activeGoal.due : "期限未标明" }}</small
            >查看全部目标 <Icon name="chev" :size="14"
          /></span>
        </button>
      </article>
      <button
        v-if="!activeGoal && a.priorStrategy.goals.length && !a.comparing"
        class="link"
        @click="a.selectPanel('goals')"
      >
        查看 T{{ a.previous }} 计划与本回合的对照 <Icon name="chev" :size="14" />
      </button>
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
      <button v-if="!gameOnly" class="audit" @click="a.selectPanel('checks')">
        <i :class="{ passed: checks.passed }"
          ><Icon :name="a.strategy.checks.length ? 'book' : 'scroll'" :size="15"
        /></i>
        法则核对<small>{{ checks.summary }}</small
        ><Icon name="chev" :size="16" />
      </button>
      <div class="journal-bottom">
        <button v-if="a.history && a.turn !== a.latest" class="primary wide" @click="a.comparePlan(a.turn)">
          <Icon name="arrow" />对照 T{{ a.latest }} 的结果
        </button>
        <button v-else-if="a.previous != null" class="primary wide" @click="a.go(a.previous)">
          <Icon name="history" />回看 T{{ a.previous }} 的{{ previousText }}
        </button>
        <button v-else class="primary wide" @click="a.selectPanel('cities')">
          <Icon name="arch" />查看文明概况
        </button>
        <div class="provenance">
          <button v-if="a.strategy.raw" @click="original">Agent 策略原文</button
          ><span v-if="a.strategy.raw">·</span>
          <template v-if="!a.strategy.raw && a.book?.current && !a.demo"
            ><button @click="currentText">最新策略原文</button><span>·</span></template
          >
          <button @click="a.selectPanel('cities')">{{ a.demo ? "示例局面" : "可见局面" }}</button>
          <template v-if="a.source.id && !gameOnly"><span>·</span><button @click="documentPart('notes')">笔记</button></template>
        </div>
      </div>
    </template>

    <template v-else-if="a.panel === 'goals'">
      <div class="eyebrow">Agent 策略　/　T{{ a.shown }}</div>
      <h2>目标与期限</h2>
      <p v-if="!a.strategy.goals.length" class="hint">未识别到本回合目标。</p>
      <template v-for="(g, i) of a.strategy.goals" :key="i">
        <section class="entry">
          <div class="spread">
            <b>{{ g.horizon }}目标</b><span>{{ g.due != null ? "到 T" + g.due : "未列期限" }}</span>
          </div>
          <h3>{{ g.text }}</h3>
          <div class="spread">
            <small>{{ goalState(g, a.shown!) }}</small>
            <button v-if="location(g)" class="link" @click="a.locate(location(g)!, true, false)">
              <Icon name="pin" :size="16" />地图定位
            </button>
          </div>
        </section>
      </template>
      <template v-if="a.priorStrategy.goals.length && !a.comparing">
        <h3>T{{ a.previous }} 的计划与本回合</h3>
        <div class="comparison" v-for="({ goal, observed, continued }, i) in outcomes" :key="i">
          <p>{{ goal.text }}</p>
          <small v-if="observed">{{ observed.source }} · T{{ a.shown }}<br />{{ observed.text }}</small>
          <small v-else>{{
            continued ? "本回合仍有同一目标，结果待核实" : "目标已变更或未记录，结果待核实"
          }}</small>
          <button v-if="observed?.point" class="link" @click="a.locate(observed.point, true, false)">
            <Icon name="pin" :size="15" />查看当前位置
          </button>
        </div>
        <div class="spread">
          <button class="link" @click="priorText">
            T{{ a.previous }} 策略原文 <Icon name="chev" :size="14" />
          </button>
          <button class="link" v-if="a.pinned != null" @click="a.pinned = undefined">取消固定</button>
        </div>
      </template>
      <button v-if="a.turn !== a.latest" class="primary wide" @click="a.comparePlan(a.turn)">
        固定这份计划，查看 T{{ a.latest }} 的结果
      </button>
      <button v-if="a.strategy.raw" class="link" @click="original">查看策略原文 <Icon name="chev" /></button>
    </template>
    <template v-else-if="a.panel === 'checks'">
      <div class="eyebrow">Agent 自述　/　T{{ a.shown }}</div>
      <h2>法则核对</h2>
      <p class="hint">以下是 Agent 写在策略中的核对结论。</p>
      <p v-for="(line, i) in a.strategy.checks" :key="i" class="entry">{{ line }}</p>
      <p v-if="!a.strategy.checks.length" class="entry">这份策略里没有可识别的核对记录。</p>
      <pre v-if="a.demo">{{ demoRules }}</pre>
      <button v-if="a.strategy.raw" class="link" @click="original">查看策略原文 <Icon name="chev" /></button>
      <button class="primary wide" @click="a.rules()"><Icon name="book" />查看法则与版本</button>
    </template>
    <template v-else-if="a.panel === 'recap'">
      <div class="eyebrow">T{{ a.beforeVisit }} → T{{ a.latest }}　/　存盘记录</div>
      <h2>在你离开的这段时间</h2>
      <p>新增城市 {{ firstSeen }} 座，初次接触 {{ contacts }} 个文明，掌握新科技 {{ techs }} 项。</p>
      <button
        v-if="a.beforeVisit != null && a.book?.strategies.includes(a.beforeVisit)"
        class="secondary wide"
        @click="a.comparePlan(a.beforeVisit)"
      >
        对照离开时的计划 <Icon name="arrow" />
      </button>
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
    <template v-else-if="a.panel === 'source'">
      <h2>{{ detailTitle }}</h2>
      <pre>{{ details }}</pre>
      <div class="buttons" v-if="a.source.id">
        <button class="link" @click="documentPart('brief')">开局简报</button>
        <button class="link" @click="documentPart('notes')">笔记</button>
        <button class="link" @click="documentPart('rule')">本局法则</button>
      </div>
    </template>
    <Run v-else-if="a.panel === 'run'" />
    <Census v-else />
  </div>
</template>
