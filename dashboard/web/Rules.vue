<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { diffLines } from "diff";
import { useAtlas, type Source } from "./atlas";
import { useLive } from "./live";
import { api, read, message } from "./api";
import { demoRules } from "./demo";
import type { Index } from "./model";
import Icon from "./Icon.vue";

const a = useAtlas(),
  live = useLive();
const source = computed(() => a.ruleSource);
const id = computed(() => source.value.id);
const current = computed(() => source.value.mode === "live" && !!id.value && id.value === live.session?.id);
const sample = computed(() => source.value.mode === "demo");
const info = shallowRef<Index>(),
  saved = ref(""),
  draft = ref(""),
  past = ref(""),
  pick = ref("basic");
const error = ref(""),
  pending = ref(false),
  ready = ref(false),
  comparing = ref(false),
  version = ref<number>();
const edit = computed(() => current.value && version.value == null && ready.value && !pending.value);
const changed = computed(() => saved.value !== draft.value);
watch(
  draft,
  (text) => {
    if (!current.value || !ready.value || pending.value) return;
    if (text === saved.value) a.ruleDrafts.delete(id.value);
    else a.ruleDrafts.set(id.value, { text, base: saved.value });
  },
  { flush: "sync" }
);
const selected = computed(() => info.value?.versions.find((v) => v.version === version.value));
const runs = computed(() => {
  const hash = version.value == null ? info.value?.ruleHash : selected.value?.hash;
  return hash ? info.value?.runs.filter((r) => r.ruleHash === hash) : [];
});
const diff = computed(() => {
  if (!comparing.value) return [];
  return diffLines(
    version.value == null ? saved.value : past.value,
    version.value == null ? draft.value : saved.value,
    { stripTrailingCr: true, ignoreNewlineAtEof: true, timeout: 300 }
  );
});
const title = computed(() => (sample.value ? "示例对局" : info.value?.title || id.value || "尚未选择对局"));
let token = 0;
async function load(s: Source) {
  const ticket = ++token;
  info.value = undefined;
  comparing.value = ready.value = false;
  error.value = saved.value = draft.value = "";
  pending.value = true;
  version.value = undefined;
  if (s.mode === "demo" || !s.id) {
    if (s.mode === "demo") draft.value = saved.value = demoRules;
    pending.value = false;
    return;
  }
  try {
    let expected: string | null | undefined;
    const [index, text] = await Promise.all([
      read<Index>(s.id, "index"),
      current.value
        ? api<{ text: string; hash?: string | null; id?: string }>("/rule").then((v) => {
            if (v.id && v.id !== s.id) throw new Error("现场已切换，请重新打开法则");
            expected = v.hash;
            return v.text;
          })
        : read<{ rule: string; truncated: boolean }>(s.id, "rule")
            .then((v) => v.rule + (v.truncated ? "\n…仅显示前段" : ""))
            .catch((e) => {
              if (message(e).includes("没有 agent/rule.md")) return "";
              throw e;
            }),
    ]);
    if (ticket !== token) return;
    info.value = expected === undefined ? index : { ...index, ruleHash: expected };
    const draftInTab = current.value && a.ruleDrafts.get(s.id);
    saved.value = text;
    draft.value = draftInTab ? draftInTab.text : saved.value;
    if (draftInTab && saved.value !== draft.value) {
      comparing.value = draftInTab.base !== text;
      a.toast(comparing.value ? "法则已更新，正在对比保留的草稿" : "已恢复本页草稿");
    }
    pick.value = index.rule || "none";
    ready.value = true;
  } catch (e) {
    if (ticket === token) error.value = message(e);
  } finally {
    if (ticket === token) pending.value = false;
  }
}
watch(source, (s) => void load(s), { immediate: true });
async function select(v?: number) {
  if (v === version.value || pending.value) return;
  comparing.value = false;
  error.value = "";
  if (v == null) {
    version.value = undefined;
    return;
  }
  pending.value = true;
  const ticket = ++token;
  try {
    const reply = await read<{ rule: string; truncated: boolean }>(id.value, "rule", { version: v });
    if (ticket !== token) return;
    if (reply.truncated) throw new Error("此版超过预览上限，请下载复盘包核对全文。");
    past.value = reply.rule;
    version.value = v;
  } catch (e) {
    if (ticket === token) error.value = message(e);
  } finally {
    if (ticket === token) pending.value = false;
  }
}
async function save(replace: boolean) {
  if (!edit.value) return;
  pending.value = true;
  error.value = "";
  const s = source.value,
    ticket = ++token;
  try {
    const result = await api<{ changed?: boolean }>("/rule", {
      id: s.id,
      expectedHash: info.value?.ruleHash,
      ...(replace ? { use: pick.value } : { text: draft.value }),
    });
    a.ruleDrafts.delete(s.id);
    if (ticket !== token) return;
    a.toast(result.changed === false ? "法则没有变化" : "现场法则已更新");
    await load(s);
  } catch (e) {
    if (ticket === token) error.value = message(e);
  } finally {
    if (ticket === token) pending.value = false;
  }
}
</script>

<template>
  <div class="desk paper">
    <section class="sheet">
      <header class="desk-head">
        <div>
          <div class="eyebrow">{{ current ? "现场法则" : "只读" }}　/　{{ title }}</div>
          <h1>文明法典</h1>
        </div>
        <div class="buttons">
          <button
            v-if="live.session && !current"
            class="secondary"
            @click="a.rules({ mode: 'live', id: live.session.id })"
          >
            编辑现场法则
          </button>
          <button class="secondary" @click="a.navigate('games')">切换对局</button>
          <button
            class="primary"
            v-if="id || sample"
            @click="a.open(current ? 'live' : sample ? 'demo' : 'record', id)"
          >
            <Icon name="map" />{{ current ? "回到现场" : "查看地图" }}
          </button>
        </div>
      </header>
      <section v-if="!id && !sample" class="blank">
        <h2>还没有正在进行的对局</h2>
        <p>从文明档案选择一局即可查阅法则。对局开始后，可以在这里编辑现场法则。</p>
        <button class="primary" @click="a.navigate('games')">查看文明档案</button>
      </section>
      <div v-else class="codex">
        <aside>
          <div class="version-list">
            <h3>版本记录</h3>
            <button :class="{ picked: version == null }" class="version" @click="select()">
              <Icon name="book" /><span
                >{{ current ? "现在生效" : "最新版本" }} {{ changed ? " · 草稿" : "" }}</span
              >
            </button>
            <button
              v-for="v in info?.versions.slice().reverse()"
              :key="v.version"
              :class="{ picked: version === v.version }"
              class="version"
              @click="select(v.version)"
            >
              <Icon name="history" /><span
                >第 {{ v.version }} 版<small>归档于 {{ v.time?.replace("T", " ").slice(0, 16) }}</small></span
              >
            </button>
            <p v-if="!info?.versions.length" class="hint">还没有更早的版本。</p>
          </div>
          <div class="effective">
            <h3>生效记录</h3>
            <p class="hint" v-if="!runs?.length">
              {{ sample ? "示例不记录运行分段。" : "没有匹配此版本的分段记录。" }}
            </p>
            <template v-else>
              <p class="hint">按每段开始时的法则文件核对。执行情况见手记中的 Agent 自述。</p>
              <button v-for="r in runs" :key="r.segment" class="link" @click="a.open('record', id, r.turn_after)">
                第 {{ r.segment }} 段 · T{{ r.turn_before ?? "—" }} → T{{ r.turn_after ?? "—" }}
                <Icon name="chev" :size="15" />
              </button>
            </template>
          </div>
        </aside>
        <div class="editor">
          <div class="spread">
            <h3>{{ version ? "第 " + version + " 版 · 只读" : current ? "法则全文" : "法则全文 · 只读" }}</h3>
            <button v-if="version || changed" class="link" @click="comparing = !comparing">
              {{ comparing ? "返回全文" : version ? "与最新版对比" : "预览改动" }}
            </button>
          </div>
          <p v-if="error" role="alert" class="bad">
            {{ error }} <button class="link" @click="load(source)">重新载入</button>
          </p>
          <template v-if="comparing">
            <p class="hint">红色为删去的行，绿色为新增的行。</p>
            <pre
              class="diff"
              v-if="diff"
            ><span v-for="(part,i) in diff" :key="i" :class="{ins:part.added,del:part.removed}">{{part.value}}</span></pre>
            <p v-else class="bad">文字过长，未能在限定时间内计算差异。</p>
          </template>
          <textarea
            v-else-if="current && version == null"
            v-model="draft"
            spellcheck="false"
            rows="16"
            aria-label="法则全文"
            :readonly="!edit"
          ></textarea>
          <pre class="rule-text" v-else>{{
            pending ? "读取中…" : (version ? past : draft) || "本局未启用法则。"
          }}</pre>
          <template v-if="current && !version">
            <div class="spread">
              <button
                v-if="changed"
                class="link"
                :disabled="!edit"
                @click="
                  draft = saved;
                  comparing = false;
                "
              >
                放弃草稿
              </button>
              <small v-else>保存后自动归档上一版。使用 MCP 时，请让客户端重新读取法则。</small>
              <button class="primary" :disabled="!edit || !changed" @click="save(false)">保存修改</button>
            </div>
            <div class="rule-switch">
              <label
                >换用登记的法则<select v-model="pick" :disabled="!edit || changed">
                  <option v-for="r in live.rules" :value="r.name" :key="r.name">{{ r.title }}</option>
                  <option value="none">不使用法则</option>
                </select></label
              >
              <button class="secondary" :disabled="!edit || changed" @click="save(true)">换成这套</button>
            </div>
          </template>
          <button
            v-else-if="current && version"
            class="secondary"
            @click="
              draft = past;
              select();
            "
          >
            载入为草稿
          </button>
          <p class="hint" v-else>{{ sample ? "当前为只读示例，开局后可编辑现场法则。" : "历史对局仅供查阅。" }}</p>
        </div>
      </div>
    </section>
  </div>
</template>
