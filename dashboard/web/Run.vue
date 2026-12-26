<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { useAtlas } from "./atlas";
import { useLive } from "./live";
import { spectator } from "./api";
import Icon from "./Icon.vue";

const a = useAtlas(), live = useLive();
const feed = ref<HTMLElement>();
watch(() => live.commands,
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
    <p>这里展示示例对局的局面与变化。进入现场可查看操作权和对局命令。</p>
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
    <button v-if="!spectator" class="link" @click="a.controls = true">打开操作台<Icon name="arrow" /></button>
    <h3>对局命令</h3>
    <div class="stream" ref="feed">
      <p v-if="!live.commands.length" class="hint">暂无命令记录</p>
      <p v-for="(item, i) in live.commands" :key="i" :class="{ bad: !item.ok }">
        <small>{{ item.time.slice(11, 19) }} </small>
        {{ item.command }} {{ item.ok ? "✓" : item.reason || item.error }}
      </p>
    </div>
  </template>
  <template v-else>
    <h2>{{ a.book?.index.title || a.source.id }}</h2>
    <dl>
      <dt>回合记录</dt><dd>{{ a.book?.index.turns ?? 0 }}</dd>
      <dt>地图快照</dt><dd>{{ a.book?.frames.length ?? 0 }}</dd>
      <dt>来源</dt><dd>{{ a.book?.index.review_only ? "只读复盘包" : "游戏记录" }}</dd>
    </dl>
  </template>
</template>
