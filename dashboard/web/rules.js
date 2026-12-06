import { state } from "./state.js";

const ruleMeta = document.querySelector("#rule-meta");
const ruleText = document.querySelector("#rule-text");
const ruleVersion = document.querySelector("#rule-version");
const rulePick = document.querySelector("#rule-pick");

async function loadRules() {
  const listed = await fetch("/rules").then(response => response.json()).catch(() => ({}));
  if (Array.isArray(listed.rules)) {
    for (const select of [rulePick, document.querySelector("#start-rule")]) {
      const current = select.value;
      const keep = select.id === "start-rule" ? select.querySelector('option[value="none"]') : null;
      select.replaceChildren();
      for (const rule of listed.rules) {
        const option = document.createElement("option");
        option.value = rule.name;
        option.textContent = rule.title || rule.name;
        select.append(option);
      }
      if (keep) select.append(keep);
      if ([...select.options].some(option => option.value === current)) select.value = current;
    }
  }
  await loadRule();
}

let ruleFor;
let ruleTicket = 0;
function syncRule() {
  const id = state.session?.id || "";
  if (id === ruleFor) return;
  ruleFor = id;
  loadRule();
}

async function loadRule(version) {
  const ticket = ++ruleTicket;
  const query = version ? `?version=${encodeURIComponent(version)}` : "";
  const result = await fetch(`/rule${query}`).then(response => response.json()).catch(() => ({ ok: false }));
  if (ticket !== ruleTicket) return;
  if (!result.ok) {
    ruleText.readOnly = false;
    document.querySelector("#rule-save").disabled = false;
    document.querySelector("#rule-use").disabled = false;
    rulePick.disabled = false;
    ruleMeta.textContent = result.reason || (state.session?.id ? "法则读不了" : "没有正在进行的局");
    if (!version) ruleText.value = "";
    return;
  }
  ruleText.value = result.text || "";
  const archived = Boolean(result.version);
  ruleText.readOnly = archived;
  document.querySelector("#rule-save").disabled = archived;
  document.querySelector("#rule-use").disabled = archived;
  rulePick.disabled = archived;
  const count = Array.isArray(result.versions) ? result.versions.length : 0;
  if (archived) {
    ruleMeta.textContent = `正在看留下的第 ${result.version} 版，只读。这一局已留下 ${count} 版。`;
    document.querySelector("#rule-hint").textContent = "这是留档，不能在这里改。要回到现在生效的全文，把「查看留下的版本」选回「现在」。";
  } else {
    ruleMeta.textContent = count ? `正在看现在生效的法则。这一局已留下 ${count} 版。` : "正在看现在生效的法则。还没有留档。";
    document.querySelector("#rule-hint").textContent = "下面是现在生效的全文。保存后，下一段 agent 读这份，上一份自动留下。";
  }
  const chosen = ruleVersion.value;
  ruleVersion.replaceChildren();
  const now = document.createElement("option");
  now.value = "";
  now.textContent = "现在";
  ruleVersion.append(now);
  for (const row of result.versions || []) {
    const option = document.createElement("option");
    option.value = String(row.version);
    option.textContent = `第 ${row.version} 版 ${String(row.time || "").slice(0, 16)}`;
    ruleVersion.append(option);
  }
  if ([...ruleVersion.options].some(option => option.value === (version || chosen))) ruleVersion.value = version || "";
}

ruleVersion.addEventListener("change", () => loadRule(ruleVersion.value));
document.querySelector("#rule-save").addEventListener("click", async () => {
  const result = await fetch("/rule", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: ruleText.value }),
  }).then(response => response.json());
  ruleMeta.textContent = result.ok ? (result.changed ? "已保存，上一版留在这一局" : "没有改动") : (result.reason || "保存失败");
  if (result.ok) await loadRule();
});
document.querySelector("#rule-use").addEventListener("click", async () => {
  const result = await fetch("/rule", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ use: rulePick.value }),
  }).then(response => response.json());
  ruleMeta.textContent = result.ok ? "已换上，上一版留在这一局" : (result.reason || "没有换上");
  if (result.ok) await loadRule();
});

export function openCurrentRule() {
  const id = state.session?.id || "";
  if (id === ruleFor) return;
  ruleFor = id;
  loadRule();
}
export function markRuleReadonly() {
  ruleMeta.textContent = "只读";
}
export { loadRules, loadRule, syncRule };
