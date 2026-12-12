<script setup lang="ts">
import { ref } from "vue";
import { barbarians, difficulties, sizes, type World } from "../src/world";

const value = defineModel<World>();
const world = ref<World>({
  tribe: "罗马",
  difficulty: "king",
  map_size: "large",
  barbarians: "roaming",
  civs: 7,
  rules: "standard",
});
function setMode(event: Event) {
  value.value = (event.target as HTMLInputElement).checked ? world.value : undefined;
}
</script>
<template>
  <section class="world">
    <label><input type="checkbox" :checked="!!value" @change="setMode" />固定开局参数</label>
    <div class="form-grid" v-if="value">
      <label>文明<input required maxlength="40" v-model.trim="world.tribe" placeholder="游戏中的文明名称" /></label>
      <label
        >难度<select v-model="world.difficulty">
          <option v-for="(title, k) in difficulties" :key="k" :value="k">{{ title }}</option>
        </select></label
      >
      <label
        >地图大小<select v-model="world.map_size">
          <option v-for="(title, k) in sizes" :key="k" :value="k">{{ title }}</option>
        </select></label
      >
      <label
        >文明数量<select v-model="world.civs">
          <option v-for="n in [3, 4, 5, 6, 7]" :key="n" :value="n">{{ n }} 个文明</option>
        </select></label
      >
      <label
        >蛮族活动<select v-model="world.barbarians">
          <option v-for="(title, k) in barbarians" :key="k" :value="k">{{ title }}</option>
        </select></label
      >
      <p class="hint">每局使用标准规则和以上设置。请在开局要求中补充发展方向。</p>
    </div>
  </section>
</template>
<style scoped>
.world > label {
  display: flex;
  align-items: center;
  gap: 9px;
  cursor: pointer;
  color: var(--teal);
}
.world input[type="checkbox"] {
  width: 16px;
  height: 16px;
  margin: 0;
}
.world .form-grid {
  margin-top: 14px;
  border-left: 2px solid #c3a676;
  padding-left: 16px;
  align-items: end;
}
.world .hint {
  font-size: 13px;
}
</style>
