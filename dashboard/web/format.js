export const KEEP_COMMANDS = 80;
export const KEEP_ACTIONS = 80;
export const KEEP_THOUGHTS = 40;
export const THOUGHT_CHARS = 4000;

export const STATUS = { running: "进行中", completed: "已完成", failed: "失败", cancelled: "已取消", timed_out: "超时" };
export const EFFORT = { none: "无", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最大", ultra: "极高" };
export const GOVERNMENT = ["无政府", "专制", "君主", "共产", "原教旨", "共和", "民主"];
const ORDERS = { [-1]: "无命令", 0: "无命令", 1: "设防中", 2: "已设防", 3: "睡眠", 6: "灌溉" };

export const num = value => new Intl.NumberFormat("zh-CN").format(value);
export const yearText = year => year === null || year === undefined ? "—" : year < 0 ? `公元前 ${-year} 年` : `公元 ${year} 年`;
export const rate = value => value === undefined ? "—" : `${value * 10}%`;
export const cell = value => value === undefined || value === null ? "" : String(value);

export function row(cells) {
  const tr = document.createElement("tr");
  for (const value of cells) {
    const td = document.createElement("td");
    td.textContent = cell(value);
    tr.append(td);
  }
  return tr;
}

export function table(headers, records, pick) {
  const el = document.createElement("table");
  const head = document.createElement("tr");
  for (const name of headers) {
    const th = document.createElement("th");
    th.textContent = name;
    head.append(th);
  }
  el.append(head);
  for (const record of records) el.append(row(pick(record)));
  return el;
}

export function orderText(orders) {
  if (orders === undefined || orders === null) return "";
  return ORDERS[orders] || `命令 ${orders}`;
}

export function movesText(left, moveUnit) {
  if (left === undefined || left === null) return "";
  if (!moveUnit) return String(left);
  const whole = Math.floor(left / moveUnit);
  const rem = left % moveUnit;
  if (!rem) return String(whole);
  return whole ? `${whole} ${rem}/${moveUnit}` : `${rem}/${moveUnit}`;
}

export function builtCount(bits) {
  if (!Array.isArray(bits)) return 0;
  let count = 0;
  for (const byte of bits) {
    let value = byte || 0;
    while (value) { count += value & 1; value >>= 1; }
  }
  return count;
}

export function unitBits(unit, view, active) {
  const bits = [];
  if (active) bits.push("选中");
  const order = orderText(unit.orders);
  if (order) bits.push(order);
  if (unit.veteran) bits.push("老兵");
  if (unit.hp_lost) bits.push(`伤 ${unit.hp_lost}`);
  if (unit.health !== undefined) bits.push(`血 ${unit.health}`);
  if (unit.att !== undefined || unit.def !== undefined) bits.push(`攻 ${cell(unit.att)} 防 ${cell(unit.def)}`);
  const moves = movesText(unit.moves_left, view?.moveUnit);
  if (moves) bits.push(`移动 ${moves}`);
  if (unit.stacked) bits.push("叠放");
  return bits;
}
