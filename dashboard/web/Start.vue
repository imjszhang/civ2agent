<script setup lang="ts">
import { computed, ref } from "vue";
import { useLive } from "./live";
import { useAtlas } from "./atlas";
import { message } from "./api";
import Icon from "./Icon.vue";
import WorldSpec from "./WorldSpec.vue";
import type { World } from "../src/world";
import MapCanvas from "./MapCanvas.vue";

const a = useAtlas(),
  live = useLive();
const spec = ref<World>();
const resume = computed(() => a.resumeId || live.session?.id || "");
const conflict = computed(() => live.session && live.session.id !== resume.value);
const name = computed(
  () => live.games.find((g) => g.id === resume.value)?.title || live.session?.title || resume.value
);
const request = ref(""),
  guide = ref(""),
  target = ref(""),
  rule = ref("basic"),
  games = ref(1),
  turns = ref(10),
  error = ref("");
async function start() {
  error.value = "";
  if (!resume.value && !request.value.trim()) {
    error.value = "先写下你希望如何开局。";
    return;
  }
  try {
    await live.play({
      op: "run",
      resume: resume.value,
      request: request.value.trim(),
      guide: guide.value,
      spec: resume.value ? undefined : spec.value,
      target: target.value,
      rule: resume.value ? "" : rule.value,
      games: resume.value ? 1 : games.value,
      turns: turns.value,
    });
    void a.open("live", live.session?.id || "");
  } catch (e) {
    error.value = message(e);
  }
}
</script>

<template>
  <div class="launch desk">
    <section class="cover">
      <MapCanvas preview />
      <div class="cover-copy">
        <div class="cover-mark"><Icon name="temple" :size="25" /> CIV2AGENT</div>
        <h1>{{ resume ? "文明续篇" : "文明启程" }}</h1>
        <p>{{ resume ? name : "从第一座城市，到一部文明史。" }}</p>
        <button @click="a.open('demo')"><Icon name="map" />浏览示例对局 <Icon name="arrow" /></button>
      </div>
    </section>
    <section class="setup paper">
      <form @submit.prevent="start">
        <div class="spread">
          <span class="eyebrow">运行计划</span
          ><button type="button" class="link" @click="a.navigate('games')">
            <Icon name="history" :size="16" />历史对局
          </button>
        </div>
        <h1>{{ resume ? "继续对局" : "创建新对局" }}</h1>
        <p class="hint" v-if="resume">{{ name }}　{{ live.session ? "· 当前进行中" : "· 从最近的存档继续" }}</p>
        <label v-else
          >开局要求
          <textarea
            v-model="request"
            name="request"
            rows="4"
            placeholder="例如，罗马人，国王难度，大地图。优先发展科学，沿海岸建城。"
            required
          ></textarea>
        </label>
        <WorldSpec v-if="!resume" v-model="spec" />
        <div class="form-grid">
          <label
            >Agent
            <select v-model="target" name="target">
              <option value="">默认{{ live.defaultTarget ? " · " + live.defaultTarget : "" }}</option>
              <option v-for="t in live.targets" :key="t" :value="t">{{ t }}</option>
            </select>
          </label>
          <label
            >攻略<select v-model="guide" name="guide">
              <option value="">{{ resume ? "沿用原攻略" : "不带攻略" }}</option>
              <option v-for="g in live.guides" :key="g.name" :value="g.name">{{ g.title }}</option>
            </select></label
          >
          <label v-if="!resume" class="full"
            >法则<select v-model="rule" name="rule">
              <option v-for="r in live.rules" :key="r.name" :value="r.name">{{ r.title }}</option>
              <option value="none">不使用法则</option>
            </select></label
          >
          <label v-if="!resume"
            >局数<input type="number" min="1" max="20" required v-model.number="games" name="games"
          /></label>
          <label
            >{{ resume ? "继续回合" : "每局回合"
            }}<input type="number" min="1" max="500" required v-model.number="turns" name="turns"
          /></label>
        </div>
        <p v-if="conflict" class="bad">当前已有另一局正在进行，请先回到现场。</p>
        <p v-else-if="!live.targets.length" class="hint">
          尚未读取到 Agent 配置。开局需要运行游戏的 Windows 主机已配置 runner/targets.json。
        </p>
        <p v-else class="hint">
          在游戏主机上{{ resume ? "继续运行" : "依次运行 " + games + " 局" }}，{{ resume ? "" : "每局" }}推进
          {{ turns }} 回合。请让游戏窗口保持可见。
        </p>
        <p
          v-if="error || live.gateway.playing || live.gateway.playError || live.gateway.playNotice"
          :class="{ bad: error || live.gateway.playError }"
          role="status"
        >
          {{ error || live.gateway.playing || live.gateway.playError || live.gateway.playNotice }}
        </p>
        <button v-if="live.running || conflict" class="primary wide" type="button" @click="a.watchLive()">
          <Icon name="map" />回到现场
        </button>
        <button v-else class="primary wide" type="submit" :disabled="live.busy || !live.connected">
          <Icon name="play" />{{ resume ? "接着玩这一局" : "开局并玩" }}
        </button>
        <button class="link" type="button" @click="a.navigate('lab')">
          <Icon name="flask" :size="16" />比较不同的 Agent 与法则
        </button>
      </form>
    </section>
  </div>
</template>
