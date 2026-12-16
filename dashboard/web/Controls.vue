<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useLive, type PlayResult } from "./live";
import { useAtlas } from "./atlas";
import { message } from "./api";
import { formatStatus, rate } from "./model";
import Icon from "./Icon.vue";

const a = useAtlas(),
  live = useLive(),
  drawer = ref<HTMLDialogElement>();
const note = ref(""),
  receiptId = ref(""),
  failed = ref(false),
  edits = ref<string[]>([]);
const game = computed(() => live.game),
  gate = computed(() => live.gateway);
const liveView = computed(() => a.atLive && !a.history && !a.comparing && a.page === "map");
const desktop = computed(() => gate.value.desktop);
const paused = computed(() => desktop.value && !["background", "requested"].includes(desktop.value.phase));
const canTransfer = computed(() => !live.busy && live.connected && (!paused.value || desktop.value?.phase === "recheck"));
const canRequest = computed(() => liveView.value && live.connected && !live.busy && !live.pendingReceipt &&
  live.session?.instance_id && (desktop.value?.phase === "blocked" ||
    (desktop.value?.phase === "background" && !gate.value.recovery_required &&
      game.value.inGame && game.value.fresh && !game.value.busy && game.value.instance_id === live.session.instance_id)));
const canControl = computed(() => liveView.value && live.holding && gate.value.source === "page" && canTransfer.value);
const identified = computed(() => canControl.value && !live.pendingReceipt &&
  game.value.fresh && game.value.connected && !game.value.busy &&
  game.value.id === live.session?.id && Boolean(game.value.instance_id) &&
  game.value.instance_id === live.session?.instance_id);
const canAct = computed(() => identified.value && !gate.value.recovery_required && game.value.turn != null);
const unsupported = computed(() => Boolean(game.value.dialog) && !["game", "windows"].includes(game.value.dialog?.via ?? ""));
const canRespond = computed(() => identified.value && game.value.turn != null && !unsupported.value && Boolean(game.value.dialog_id)
  && (!gate.value.recovery_required || gate.value.pending_dialog));
const canCloseCity = computed(() => canRespond.value && !game.value.dialog && Boolean(game.value.cityWindow));
const canSetRates = computed(() => game.value.taxWindow
  ? canRespond.value && !game.value.dialog : canAct.value);
const canRecover = computed(
  () => canControl.value && gate.value.recovery_required && !live.pendingReceipt && Boolean(live.session?.instance_id || !live.present)
);
const confirming = ref<number>();
watch(() => desktop.value?.phase, () => { note.value = ""; });
watch(() => gate.value.revision, () => {
  confirming.value = undefined;
  note.value = "";
  receiptId.value = "";
});
const initialForm = () => ({
  unit: game.value.activeUnit != null && game.value.activeUnit >= 0 ? game.value.activeUnit : undefined,
  x: a.chosen?.x,
  y: a.chosen?.y,
  city: game.value.cities.find((c) => c.x === a.chosen?.x && c.y === a.chosen?.y)?.index,
  item: "",
  tax: game.value.taxWindow?.tax_rate ?? game.value.civ?.tax_rate,
  science: game.value.taxWindow?.science_rate ?? game.value.civ?.science_rate,
});
const form = ref(initialForm());
watch([() => game.value.instance_id, () => game.value.turn, () => game.value.dialog_id], () => {
  form.value = initialForm();
});
onMounted(() => {
  drawer.value!.showModal();
  void live.checkLease();
});
const editValues = computed(() => {
  const fields = game.value.dialog?.edits || [];
  // Responses use positional strings. Never shift inputs if a control is missing.
  if (!fields.every((field, i) => field.index === i && typeof field.text === "string")) return [];
  return fields.map((field) => field.text);
});
watch(
  () => JSON.stringify([game.value.dialog_id, game.value.dialog?.title, game.value.dialog?.edits]),
  () => {
    edits.value = [...editValues.value];
  },
  { immediate: true }
);
function describeOutcome(result: { effect?: string | null; acknowledgement?: boolean | null;
  requires_response?: boolean | null; ok: boolean | null; reason?: string; error?: string; status?: string }) {
  const labels: Record<string, string> = { applied: "操作已生效", partial: "操作部分生效，请核对现场",
    unchanged: "局面未变化", blocked: "操作受阻", unknown: "效果待确认，请核对现场，勿重发命令" };
  const effect = result.effect ?? (result.status === "unknown" ? "unknown" : undefined);
  const detail = result.acknowledgement ? "已确认上一回合，本次未推进"
    : effect ? labels[effect] : result.ok ? "操作完成" : result.reason || result.error || "结果待确认";
  const blocked = effect === "blocked" && result.reason ? "，" + result.reason : "";
  return detail + blocked + (result.requires_response ? "，请处理当前窗口" : "");
}
function showOutcome(result: PlayResult) {
  failed.value = result.ok !== true || result.effect === "blocked" || result.effect === "unknown";
  note.value = describeOutcome(result);
  receiptId.value = result.request_id ?? "";
}
async function checkReceipt() {
  try {
    showOutcome(await live.readReceipt());
  } catch (e) {
    failed.value = true;
    note.value = message(e);
  }
}
async function execute(op: string, tool?: string, args?: Record<string, unknown>) {
  if (op === "recover" && !canRecover.value) return;
  const revision = confirming.value;
  confirming.value = undefined;
  failed.value = false;
  note.value = "正在执行…";
  receiptId.value = "";
  try {
    if (op === "request_desktop") {
      if (!canRequest.value) return;
      const result = await live.play({ op, revision: gate.value.revision, id: live.session?.id,
        instance_id: live.session?.instance_id });
      note.value = result.reason || "请在 Windows 本机确认";
      return;
    }
    if (op === "recover") {
      // Only the current session can be verified, never a selected replay.
      const id = live.session?.id ?? "";
      const turn = game.value.connected && game.value.fresh && game.value.inGame && !game.value.busy ? game.value.turn ?? undefined : undefined;
      const result = await live.play({ op, id, instance_id: live.session?.instance_id, turn });
      const scene = !result.active ? "无活动局" :
        result.turn != null ? `${result.id} · T${result.turn}` :
        `${result.id} · ${result.running ? "未进入对局" : "游戏已退出"}`;
      failed.value = Boolean(result.recovery_required);
      note.value = `已核对现场（${scene}）。` + (result.recovery_required
        ? "上次操作的效果仍未确认，写入继续暂停。" : "请检查上次操作的实际效果，再决定下一步。");
      return;
    }
    if (op === "act") {
      showOutcome(await live.play({ op, tool, args, id: game.value.id,
        instance_id: game.value.instance_id, turn: game.value.turn ?? undefined }));
      return;
    }
    const result = await live.play({ op, revision });
    note.value = result.reason || (op === "release" ? "操作权已交回" : "已取得操作权");
  } catch (e) {
    failed.value = true;
    note.value = message(e);
  }
}
function act(tool: string, args: Record<string, unknown> = {}) {
  if (tool === "close-city" && canCloseCity.value)
    void execute("act", tool, { dialog_id: game.value.dialog_id });
  else if (tool === "rates" && canSetRates.value)
    void execute("act", tool, { ...args, dialog_id: game.value.taxWindow ? game.value.dialog_id : undefined });
  else if (tool !== "close-city" && tool !== "rates" && canAct.value) void execute("act", tool, args);
}
function respond(text?: string, index?: number) {
  if (!canRespond.value) return;
  void execute("act", "respond", {
    dialog_id: game.value.dialog_id,
    ...(index == null ? { text } : { option: index }),
    ...(edits.value.some((value, i) => value !== editValues.value[i]) ? { edit: edits.value } : {}),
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
                  : game.reason || "未连接"
          }}
        </dd>
        <dt v-if="live.session">会话</dt>
        <dd v-if="live.session">{{ formatStatus(live.session.status) }}</dd>
        <dt>操作权</dt>
        <dd>{{ live.owner }}</dd>
        <dt v-if="gate.command">执行中</dt>
        <dd v-if="gate.command">{{ gate.command }} {{ gate.since?.slice(11, 19) }}</dd>
        <dt v-if="gate.last">最近操作</dt>
        <dd v-if="gate.last">
          {{ gate.last.source === "mcp" ? "MCP · " + gate.last.client : "手动" }} ·
          {{ gate.last.command }} · {{ describeOutcome(gate.last) }}
        </dd>
      </dl>
      <section v-if="desktop && live.session" class="box">
        <h3>Windows 游戏桌面</h3>
        <p role="status">{{ desktop.reason }}</p>
        <p v-if="desktop.visit && desktop.visit.instance_id === live.session.instance_id" class="hint">
          切入 {{ desktop.visit.enter_ms }} 毫秒
          <template v-if="desktop.visit.via === 'forced'"> · 异常返回，需本机复核</template>
          <template v-else-if="desktop.visit.return_ms != null">
            · {{ desktop.visit.via === "hotkey" ? "热键" : "按钮" }}返回 {{ desktop.visit.return_ms }} 毫秒
          </template>
        </p>
        <p v-if="desktop.changes?.length" class="hint">需核对　{{ desktop.changes.join("、") }}</p>
        <template v-if="desktop.phase === 'background' || desktop.phase === 'blocked'">
          <p class="hint">只向游戏主机发出请求。本机确认后才会切换整个桌面并暂停自动操作。</p>
          <button class="secondary wide" :disabled="!canRequest" @click="execute('request_desktop')">
            {{ desktop.phase === "blocked" ? "请求本机复核" : "请求切到游戏桌面" }}
          </button>
        </template>
      </section>
      <section v-if="live.pendingReceipt && !live.pending" class="box">
        <p>上次操作的回包尚未确认，请勿重复操作。</p>
        <p class="hint">操作编号　{{ live.pendingReceipt }}</p>
        <button class="secondary wide" :disabled="!live.connected" @click="checkReceipt">查询原操作回执</button>
      </section>
      <section v-if="gate.recovery_required || (live.pendingReceipt && !live.pending)" class="box">
        <h3 class="bad" role="alert">写入已暂停</h3>
        <p v-if="paused">切回后须重新取得操作权并核对现场。旧指令不会重放。</p>
        <p v-else>请先确认上次操作的实际效果。核对现场不会重发命令。</p>
        <p v-if="live.session?.id">当前局号　{{ live.session.id }}</p>
        <p v-else-if="live.present">尚未取得活动局号，请等待现场更新。</p>
        <p v-else>当前未显示活动局，请确认游戏已退出。</p>
        <button v-if="live.holding && liveView" class="primary wide" :disabled="!canRecover" @click="execute('recover')">
          核对现场并解除暂停
        </button>
        <p v-else-if="!live.holding" class="hint">当前操作权持有人可以核对现场。</p>
      </section>
      <p role="status" v-if="note" :class="['feedback', { bad: failed }]">{{ note }}</p>
      <p class="hint" v-if="receiptId">操作编号　{{ receiptId }}</p>
      <template v-if="live.holding">
        <p class="hint">手动操作结束后请交回操作权。MCP 客户端需要重新领取操作权并核对局面。</p>
        <button class="secondary wide" :disabled="!canTransfer" @click="execute('release')">交回操作权</button>
      </template>
      <button v-if="!liveView && (live.present || gate.recovery_required)" class="primary wide" @click="a.watchLive()">
        进入现场 <Icon name="arrow" />
      </button>
      <p v-else-if="!live.present && !gate.recovery_required" class="hint">请在 MCP 客户端开局或续玩。对局开始后可在现场手动干预。</p>
      <template v-if="liveView && (live.present || gate.holder || gate.recovery_required)">
        <template v-if="!live.holding">
          <button v-if="!gate.holder" class="primary wide" :disabled="!canTransfer" @click="execute('claim')">
            取得操作权
          </button>
          <section v-else-if="confirming != null" class="box">
            <h3>从 {{ live.owner }} 接管？</h3>
            <p>接管会立即撤销对方的操作权。<span v-if="gate.source === 'mcp'">MCP 客户端仍会运行，请在客户端暂停自动操作。</span></p>
            <div class="buttons">
              <button class="danger" :disabled="!canTransfer" @click="execute('takeover')">确认接管</button>
              <button class="secondary" @click="confirming = undefined">取消</button>
            </div>
          </section>
          <button v-else class="secondary wide" :disabled="!canTransfer" @click="confirming = gate.revision">
            {{ gate.command ? "等待当前操作完成" : "手动接管" }}
          </button>
        </template>
        <section v-if="game.notice" class="entry">
          <h3>{{ game.notice.title || "提示" }}</h3>
          <p>{{ game.notice.text }}</p>
        </section>
        <p v-if="game.cityWindow">
          城市窗口　{{ game.cityWindow.name }}{{ game.cityWindow.modal ? " · 等待关闭" : "" }}
          <button class="secondary" :disabled="!canCloseCity" @click="act('close-city')">关闭城市窗口</button>
        </p>
        <p v-if="game.taxWindow">
          税率窗口　税收 {{ rate(game.taxWindow.tax_rate) }} · 科研 {{ rate(game.taxWindow.science_rate) }} · 奢侈
          {{ rate(game.taxWindow.lux_rate) }}
        </p>
        <section v-if="game.dialog" class="box">
          <h3>{{ game.dialog.title || "游戏对话框" }}</h3>
          <pre>{{ game.dialog.text }}</pre>
          <p v-if="unsupported" class="bad">
            当前控件无法在后台安全应答，已停止操作。
          </p>
          <label v-for="(_, i) in edits" :key="i"
            >输入框 {{ i + 1 }}
            <input
              v-model="edits[i]"
              :disabled="!canRespond"
              autocomplete="off"
              :aria-label="'对话框输入 ' + (i + 1)"
            />
          </label>
          <div class="buttons">
            <button
              v-for="o in game.dialog.options"
              :key="o.index"
              :disabled="!canRespond || o.disabled"
              class="secondary"
              :aria-pressed="o.checked ?? (o.index != null && o.index === game.dialog.selected)"
              @click="respond(o.text, o.index)"
            >
              <span v-if="o.list != null">列表 {{ o.list + 1 }} · </span>
              <span v-if="o.checked != null">{{ o.checked ? "☑" : "☐" }}</span>
              {{ o.text || o.index }}
            </button>
            <button
              v-for="text in game.dialog.buttons"
              :key="text"
              class="primary"
              :disabled="!canRespond"
              @click="respond(text)"
            >
              {{ text }}
            </button>
          </div>
        </section>
        <details v-if="live.present" :open="live.holding">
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
          </fieldset>
          <fieldset :disabled="!canSetRates || !game.inGame">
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
      <footer class="spread">
        <button class="link" @click="a.navigate('games')"><Icon name="history" />历史对局</button>
        <form method="post" action="/logout">
          <button class="link"><Icon name="exit" />退出登录</button>
        </form>
      </footer>
    </section>
  </dialog>
</template>
