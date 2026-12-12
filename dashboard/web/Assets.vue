<script setup lang="ts">
import { ref, watch } from "vue";
import { api, message } from "./api";
import { useLive } from "./live";

const live = useLive();
const kinds = { guides: "攻略", rules: "法则", presets: "开局预设", saves: "原生存档" };
const kind = ref<keyof typeof kinds>("guides");
const name = ref(""), original = ref(""), body = ref(""), previous = ref(""), note = ref("");
const items = ref<{name: string; title: string}[]>([]), versions = ref<string[]>([]), files = ref<string[]>([]);
const busy = ref(false);
const request = <T,>(op: string, fields = {}) => api<T>("/library", { op, kind: kind.value, ...fields });
async function run(fn: () => Promise<void>) {
  busy.value = true;
  note.value = "";
  try { await fn(); } catch (e) { note.value = message(e); }
  finally { busy.value = false; }
}
function clear() {
  name.value = original.value = previous.value = body.value = note.value = "";
  versions.value = files.value = [];
}
async function refresh() {
  items.value = (await request<{items: typeof items.value}>("list")).items;
}
watch(kind, () => {
  clear();
  items.value = [];
  if (kind.value !== "saves") void run(refresh);
}, { immediate: true });
async function read(id: string, version?: string) {
  const data = await request<{text: string}>("read", { name: id, version });
  body.value = data.text;
  if (!version) {
    previous.value = body.value;
    name.value = original.value = id;
    versions.value = (await request<{versions: string[]}>("history", { name: id })).versions;
  }
}
async function save() {
  await request("put", { name: name.value, text: body.value,
    previous: original.value === name.value ? previous.value : undefined });
  await refresh();
  if (kind.value === "rules") live.rules = items.value;
  await read(name.value);
  note.value = "已保存。现有对局保留自己的副本。";
}
async function upload(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (kind.value !== "saves") {
    clear();
    name.value = file.name.replace(/\.[^.]+$/, "");
    body.value = await file.text();
    return;
  }
  if (!name.value || !/\.sav$/i.test(file.name) || file.size > 16 * 1024 ** 2)
    throw new Error("先填写新对局编号，再选择不超过 16 MiB 的 SAV 文件");
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  await request("import_save", { id: name.value, data });
  await live.refreshGames();
  note.value = "已导入。请在 MCP 客户端续玩以确认文明和回合。";
}
function download(file: string, data: BlobPart) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data]));
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function list(id: string) {
  files.value = [];
  name.value = original.value = id;
  files.value = (await request<{saves:string[]}>("saves", {id})).saves;
  if (!files.value.length) note.value = "这局没有原生存档";
}
async function exportSave(file: string) {
  const {data} = await request<{data:string}>("export_save", {id: original.value, name: file});
  download(file, Uint8Array.from(atob(data), c => c.charCodeAt(0)));
}
</script>
<template>
  <div class="desk paper"><section class="sheet">
    <header class="desk-head">
      <h1>资料库</h1>
      <div class="switches">
        <button v-for="(label,k) in kinds" :key="k" :class="{active:kind===k}" :disabled="busy" @click="kind=k">{{ label }}</button>
      </div>
    </header>
    <fieldset class="codex" :disabled="busy">
      <aside>
        <button class="link" @click="clear">＋ 新建{{ kinds[kind] }}</button>
        <template v-if="kind==='saves'">
          <button class="version" v-for="g in live.games" :key="g.id" @click="run(()=>list(g.id))">{{g.title || g.id}}</button>
        </template>
        <button v-for="item in items" :key="item.name" class="version" :class="{picked:original===item.name}" @click="run(()=>read(item.name))">{{item.title}}</button>
      </aside>
      <div class="editor">
        <label>{{kind==='saves'?'导入为新对局编号':'名称 · 修改名称可另存副本'}}<input v-model.trim="name" placeholder="小写英文、数字、短横线或下划线" /></label>
        <label>导入文件 <input type="file" :accept="kind==='saves'?'.sav':kind==='presets'?'.json':'.md'" @change="run(()=>upload($event))" /></label>
        <p role="status">{{note}}</p>
        <template v-if="kind==='saves'">
          <p class="hint">仅导入可信来源的存档。选择左侧已有对局可以下载存档。</p>
          <button v-for="file in files" :key="file" class="link" @click="run(()=>exportSave(file))">下载 {{file}}</button>
        </template>
        <template v-else>
          <div class="buttons">
            <button class="primary" :disabled="!body || !name" @click="run(save)">保存到资料库</button>
            <button class="secondary" :disabled="!body || !name" @click="download(name+(kind==='presets'?'.json':'.md'),body)">导出文件</button>
            <button class="link" v-for="v in versions" :key="v" @click="run(()=>read(original,v))">载入版本 {{v}}</button>
          </div>
          <textarea v-model="body" :placeholder="kind==='presets'?'开局参数 JSON':'Markdown 正文'" aria-label="资料正文"></textarea>
        </template>
      </div>
    </fieldset>
  </section></div>
</template>
<style scoped>
fieldset { min-width:0; margin:0; padding:0; border:none }
.switches { flex-wrap:wrap }
.switches button { white-space:nowrap; padding:7px 12px }
.version { overflow-wrap:anywhere }
</style>
