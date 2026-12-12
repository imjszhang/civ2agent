<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useLive } from "./live";
import { useAtlas } from "./atlas";
import { message } from "./api";
import { formatStatus, rate } from "./model";
import Icon from "./Icon.vue";

const a = useAtlas(),
  live = useLive(),
  drawer = ref<HTMLDialogElement>();
const note = ref(""),
  failed = ref(false),
  edits = ref<string[]>([]);
const game = computed(() => live.game),
  gate = computed(() => live.gateway);
const liveView = computed(() => a.atLive && !a.history && !a.comparing && a.page === "map");
const canAct = computed(
  () => liveView.value && live.holding && !live.busy && live.connected && game.value.connected && !game.value.busy
);
const canStart = computed(() => !live.busy && live.connected);
const form = ref({
  unit: game.value.activeUnit != null && game.value.activeUnit >= 0 ? game.value.activeUnit : undefined,
  x: a.chosen?.x,
  y: a.chosen?.y,
  city: game.value.cities.find((c) => c.x === a.chosen?.x && c.y === a.chosen?.y)?.index,
  item: "",
  tax: game.value.civ?.tax_rate,
  science: game.value.civ?.science_rate,
});
onMounted(() => {
  drawer.value!.showModal();
  void live.checkLease();
});
watch(
  () => JSON.stringify([game.value.dialog?.title, game.value.dialog?.edits]),
  () => {
    edits.value = [...(game.value.dialog?.edits || [])];
  },
  { immediate: true }
);
async function execute(op: string, tool?: string, args?: Record<string, unknown>) {
  failed.value = false;
  note.value = "正在执行…";
  try {
    const result = await live.play({ op, tool, args });
    if (op === "stop") {
      note.value = ""; // Follow the gateway until the child exits and the lease is released.
      return;
    }
    note.value =
      result.reason ||
      (
        { claim: "已取得操作权", release: "操作权已交回" } as Record<string, string>
      )[op] ||
      "操作完成";
  } catch (e) {
    failed.value = true;
    note.value = message(e);
  }
}
function act(tool: string, args: Record<string, unknown> = {}) {
  if (canAct.value) void execute("act", tool, args);
}
function respond(text?: string, index?: number) {
  act("respond", {
    ...(text ? { text } : { option: index }),
    ...(edits.value.some((value, i) => value !== game.value.dialog?.edits?.[i]) ? { edit: edits.value } : {}),
  });
}
</script>
<template>
  <dialog ref="drawer" class="drawer paper" @cancel.prevent="a.controls = false" @click.self="a.controls = false">
    <section class="drawer-inner">
      <div class="spread">
        <div class="eyebrow">现场　/　{{ gate.lan ? "局域网" : "仅本机" }}</div>
        <button aria-label="关闭操作台" @click="a.controls = false"><Icon name="cross" :size="24" /></button>
      </div>
      <h2>操作台</h2>
      <h3>{{ live.session?.title || live.state }}</h3>
      <dl>
        <dt>观察页</dt>
        <dd>{{ live.connected ? "已连接" : "连接中断" }}</dd>
        <dt>游戏</dt>
        <dd>
          {{
            game.busy
              ? game.reason || "忙碌"
              : game.inGame
                ? "对局中 · T" + game.turn
                : game.connected
                  ? "已连接 · 未进入对局"
                  : "未连接"
          }}
        </dd>
        <dt v-if="live.session">会话</dt>
        <dd v-if="live.session">{{ formatStatus(live.session.status) }}</dd>
        <dt>Agent</dt>
        <dd>
          {{
            live.running ? gate.playing : live.run ? live.model + " · " + formatStatus(live.run.status) : "未运行"
          }}
        </dd>
        <dt>操作权</dt>
        <dd>{{ live.holding ? "本页持有" : gate.holder || "无人持有" }}</dd>
        <dt v-if="gate.command">执行中</dt>
        <dd v-if="gate.command">{{ gate.command }} {{ gate.since?.slice(11, 19) }}</dd>
        <dt v-if="gate.last">最近操作</dt>
        <dd v-if="gate.last">{{ gate.last.command }} · {{ gate.last.ok ? "完成" : gate.last.reason || "失败" }}</dd>
      </dl>
      <p v-if="gate.playError" role="alert" class="bad">{{ gate.playError }}</p>
      <p v-else-if="gate.playNotice" role="status" class="feedback">{{ gate.playNotice }}</p>
      <p role="status" v-if="note" :class="['feedback', { bad: failed }]">{{ note }}</p>
      <button v-if="!liveView && live.present" class="primary wide" @click="a.watchLive()">
        进入现场 <Icon name="arrow" />
      </button>
      <button v-else-if="!live.present" class="primary wide" @click="a.start()">
        <Icon name="flag" />配置新对局
      </button>
      <template v-else-if="liveView">
        <button
          v-if="live.running"
          class="danger wide"
          :disabled="!live.connected || !!gate.command || live.pending || gate.stopping"
          @click="execute('stop')"
        >
          <Icon name="stop" />{{ gate.stopping ? "停止中…" : "停止安排并交回操作权" }}
        </button>
        <button
          v-else-if="live.session"
          class="primary wide"
          :disabled="!canStart"
          @click="a.start(live.session.id)"
        >
          接着玩这一局 <Icon name="arrow" />
        </button>
        <section v-if="game.notice" class="entry">
          <h3>{{ game.notice.title || "提示" }}</h3>
          <p>{{ game.notice.text }}</p>
        </section>
        <p v-if="game.cityWindow">
          城市窗口　{{ game.cityWindow.name }}{{ game.cityWindow.modal ? " · 等待关闭" : "" }}
        </p>
        <p v-if="game.taxWindow">
          税率窗口　税收 {{ rate(game.taxWindow.tax_rate) }} · 科研 {{ rate(game.taxWindow.science_rate) }} · 奢侈
          {{ rate(game.taxWindow.lux_rate) }}
        </p>
        <section v-if="game.dialog" class="box">
          <h3>{{ game.dialog.title || "游戏对话框" }}</h3>
          <pre>{{ game.dialog.text }}</pre>
          <p v-if="game.dialog.via === 'mouse'" class="bad">
            应答会移动游戏主机的鼠标。请保持游戏在前台，期间不要动鼠标。
          </p>
          <label v-for="(_, i) in edits" :key="i"
            >输入框 {{ i + 1 }}
            <input
              v-model="edits[i]"
              :disabled="!canAct"
              autocomplete="off"
              :aria-label="'对话框输入 ' + (i + 1)"
            />
          </label>
          <div class="buttons">
            <button
              v-for="o in game.dialog.options"
              :key="o.index"
              :disabled="!canAct || o.disabled"
              class="secondary"
              :aria-pressed="o.index != null && o.index === game.dialog.selected"
              @click="respond(o.text, o.index)"
            >
              {{ o.text || o.index }}
            </button>
            <button
              v-for="text in game.dialog.buttons"
              :key="text"
              class="primary"
              :disabled="!canAct"
              @click="respond(text)"
            >
              {{ text }}
            </button>
          </div>
        </section>
        <template v-if="!live.running">
          <div class="buttons">
            <button v-if="!live.holding" class="secondary" :disabled="!canStart" @click="execute('claim')">
              取得操作权
            </button>
            <button
              v-if="live.holding || gate.holder"
              class="secondary"
              :disabled="!canStart"
              @click="execute('release')"
            >
              {{ live.holding ? "交回操作权" : "交回空闲租约" }}
            </button>
          </div>
          <details :open="live.holding">
            <summary>单步操作</summary>
            <fieldset :disabled="!canAct || !game.inGame">
              <div class="buttons">
                <button class="secondary" @click="act('checkpoint')">存盘</button>
                <button class="primary" @click="act('end-turn')">结束回合 <Icon name="arrow" /></button>
              </div>
              <form class="step" @submit.prevent="act('move', { unit: form.unit, x: form.x, y: form.y })">
                <label>单位编号<input type="number" min="0" v-model.number="form.unit" required /></label>
                <label>X<input type="number" min="0" v-model.number="form.x" required /></label>
                <label>Y<input type="number" min="0" v-model.number="form.y" required /></label>
                <button class="secondary">走一步</button>
              </form>
              <form class="step" @submit.prevent="act('produce', { city: form.city, item: form.item })">
                <label>城市编号<input type="number" min="0" v-model.number="form.city" required /></label>
                <label>生产项目<input v-model.trim="form.item" required /></label>
                <button class="secondary">改产</button>
              </form>
              <form class="step" @submit.prevent="act('rates', { tax: form.tax, science: form.science })">
                <label>税收 0–10<input type="number" min="0" max="10" v-model.number="form.tax" required /></label>
                <label
                  >科研 0–10<input type="number" min="0" max="10" v-model.number="form.science" required
                /></label>
                <button class="secondary">设定</button>
              </form>
            </fieldset>
          </details>
        </template>
      </template>
      <button
        v-if="!live.present && gate.holder"
        class="secondary wide"
        :disabled="!canStart"
        @click="execute('release')"
      >
        {{ live.holding ? "交回操作权" : "交回空闲租约" }}
      </button>
      <footer class="spread">
        <button class="link" @click="a.navigate('games')"><Icon name="history" />历史对局</button>
        <form method="post" action="/logout">
          <button class="link"><Icon name="exit" />退出登录</button>
        </form>
      </footer>
    </section>
  </dialog>
</template>
