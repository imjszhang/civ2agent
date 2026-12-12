<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useLive } from "./live";
import { useAtlas } from "./atlas";
import { number, formatStatus } from "./model";
import Icon from "./Icon.vue";

const a = useAtlas(),
  live = useLive();
const tab = ref<"actions" | "commands" | "thoughts">("commands");
const feed = ref<HTMLElement>();
const stream = computed(() => live[tab.value]);
const tabs = { commands: "对局命令", actions: "分段行动", thoughts: "分段思考" };
const usage = computed(() => live.run?.usage);
const model = computed(() => {
  const r = live.run;
  return (
    [r?.model, r?.requestedModel && r.requestedModel !== r.model ? "配置 " + r.requestedModel : ""]
      .filter(Boolean)
      .join(" · ") || "未回报"
  );
});
const history = computed(() =>
  a.book?.index.runs
    .filter((run) => a.shown === a.latest || (run.turn_after != null && run.turn_after <= (a.shown ?? -1)))
    .slice()
    .reverse()
);
watch(
  stream,
  async () => {
    const el = feed.value;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 36) {
      await nextTick();
      el.scrollTop = el.scrollHeight;
    }
  },
  { deep: true }
);
</script>
<template>
  <div class="eyebrow">运行记录　/　{{ a.history ? "回顾" : a.demo ? "示例" : "现场" }}</div>
  <template v-if="a.demo">
    <h2>只读示例</h2>
    <p>这里展示示例对局的局面和策略。进入现场可查看操作权和对局命令。</p>
    <dl>
      <dt>回合</dt>
      <dd>T{{ a.shown }}</dd>
      <dt>数据来源</dt>
      <dd>本地示例</dd>
      <dt>操作权</dt>
      <dd>无</dd>
    </dl>
    <button class="primary wide" @click="a.watchLive()">前往现场<Icon name="arrow" /></button>
  </template>
  <template v-else-if="a.atLive && !a.history && !a.comparing">
    <h2>{{ live.session?.title || "游戏现场" }}</h2>
    <dl>
      <dt>操作权</dt>
      <dd>{{ live.owner }}</dd>
      <template v-if="live.connected && live.gateway.command">
        <dt>执行中</dt>
        <dd>{{ live.gateway.command }}</dd>
      </template>
    </dl>
    <p class="hint" v-if="live.connected && live.gateway.source === 'mcp'">
      MCP 客户端自行决策。它使用的模型和思考过程不会自动写入主机的分段记录。
    </p>
    <button class="link" @click="a.controls = true">打开操作台<Icon name="arrow" /></button>
    <h3 v-if="live.run">主机最近的运行分段</h3>
    <dl v-if="live.run">
      <dt>分段 Agent</dt>
      <dd>{{ [live.run.adapter, live.run.target].filter(Boolean).join(" · ") || "未回报" }}</dd>
      <dt>记录状态</dt>
      <dd>{{ formatStatus(live.run.status) }}</dd>
      <dt>模型</dt>
      <dd>{{ model }}</dd>
      <dt>推理强度</dt>
      <dd>{{ live.run.effort || "未设置" }}</dd>
      <dt>本段 Token</dt>
      <dd>{{ number(usage?.total) }}</dd>
      <dt v-if="live.earlier">分段合计</dt>
      <dd v-if="live.earlier">{{ number(live.earlier.total + (usage?.total || 0)) }}</dd>
    </dl>
    <p class="hint" v-if="usage">
      输入 {{ number(usage.input) }} · 输出 {{ number(usage.output) }} · 缓存读 {{ number(usage.cached) }} · 缓存写
      {{ number(usage.cacheWrite) }} · 推理 {{ number(usage.reasoning) }}
    </p>
    <details v-if="live.prompt">
      <summary>本段任务</summary>
      <pre>{{ live.prompt }}</pre>
    </details>
    <div class="switches">
      <button v-for="(v, k) in tabs" :key="k" :class="{ active: tab === k }" @click="tab = k">{{ v }}</button>
    </div>
    <div class="stream" ref="feed">
      <p v-if="!stream.length" class="hint">暂无{{ tabs[tab] }}记录</p>
      <p v-for="(item, i) in stream" :key="i" :class="{ bad: 'ok' in item && !item.ok }">
        <small v-if="'time' in item">{{ item.time.slice(11, 19) }} </small>
        <b v-if="'kind' in item && item.kind === 'tool'">工具　</b>
        {{ "command" in item ? item.command + (item.ok ? " ✓" : " · " + (item.reason || item.error)) : item.text }}
      </p>
    </div>
  </template>
  <template v-if="!a.demo">
    <h3>主机分段记录</h3>
    <p class="hint" v-if="!history?.length">暂无分段记录</p>
    <div v-for="r in history" :key="r.segment" class="entry">
      <div class="spread">
        <b>{{ r.target || r.adapter || "Agent" }} · 第 {{ r.segment }} 段</b>{{ formatStatus(r.status) }}
      </div>
      <small
        >T{{ r.turn_before ?? "—" }} → T{{ r.turn_after ?? "—" }} · {{ r.model || "模型未回报" }} ·
        {{ number(r.usage?.total) }} Token</small
      >
      <p>{{ r.summary }}</p>
    </div>
  </template>
</template>
