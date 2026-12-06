import { state } from "./state.js";
import { EFFORT, STATUS, num } from "./format.js";

const runBox = document.querySelector("#run");

function effortText(value) {
  if (!value) return "未设置";
  return EFFORT[value] ?? value;
}

function modelText(view) {
  const reported = view.model;
  const requested = view.requestedModel;
  if (!reported && !requested) return "—";
  if (!reported) return `${requested}（尚未回报）`;
  if (!requested || requested.toLowerCase() === reported.toLowerCase()) return reported;
  return `${reported}（配置 ${requested}）`;
}

function usageText(usage) {
  if (!usage) return "还没有上报";
  const parts = [`输入 ${num(usage.input)}`, `输出 ${num(usage.output)}`];
  if (usage.cached !== null) parts.push(`缓存读 ${num(usage.cached)}`);
  if (usage.cacheWrite !== null) parts.push(`缓存写 ${num(usage.cacheWrite)}`);
  if (usage.reasoning !== null) parts.push(`推理 ${num(usage.reasoning)}`);
  return parts.join(" · ");
}

function addTokens(left, right) {
  if (!left) return right;
  if (!right) return left;
  const field = (a, b) => a === null && b === null ? null : (a ?? 0) + (b ?? 0);
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cached: field(left.cached, right.cached),
    cacheWrite: field(left.cacheWrite, right.cacheWrite),
    reasoning: field(left.reasoning, right.reasoning),
    total: left.total + right.total,
  };
}

function stat(dl, label, value, total) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  if (total) dd.className = "total";
  dd.textContent = value;
  dl.append(dt, dd);
}

function renderRun() {
  runBox.replaceChildren();
  const view = state.run;
  const session = state.session;
  if (!session && !view) {
    runBox.textContent = "这一段还没开始";
    return;
  }
  if (session) {
    const title = document.createElement("p");
    title.textContent = `${session.title}（${session.status || "进行中"}）`;
    runBox.append(title);
  }
  if (!view) return;
  const dl = document.createElement("dl");
  dl.className = "stats";
  stat(dl, "适配器", [view.adapter, view.target].filter(Boolean).join(" · ") || "—");
  stat(dl, "状态", STATUS[view.status] || view.status || "—");
  stat(dl, "模型", modelText(view));
  stat(dl, "推理强度", effortText(view.effort));
  stat(dl, "用量", usageText(view.usage));
  if (view.usage) stat(dl, state.earlier ? "本段合计" : "合计", num(view.usage.total), true);
  if (state.earlier) stat(dl, "本局合计", num(addTokens(state.earlier, view.usage).total), true);
  runBox.append(dl);
}

export { renderRun };
