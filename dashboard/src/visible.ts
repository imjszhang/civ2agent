import { validTurnControls } from "../../cli/turn-controls.mjs";
import { validReports } from "../../cli/reports.mjs";

/** Imported frames are untrusted. Allowlist each nested field. */
type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
function pick(obj: Row, fields: string): Row {
  const out: Row = {};
  for (const key of fields.split(" ")) {
    const v = obj[key];
    if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isSafeInteger(v)) out[key] = v;
  }
  return out;
}
function items(v: unknown, fn: (r: Row) => Row) {
  return Array.isArray(v) ? v.filter(row).map(fn) : [];
}
function strings(v: unknown) {
  return Array.isArray(v) && v.every(x => typeof x === "string") ? v : null;
}
export function visibleDialog(x: unknown): Row | null {
  if (!row(x)) return null;
  const d = pick(x, "title text window kind default via selected button film_kind page_kind scene dialog_id");
  if (d.page_kind === "intelligence" || d.title === "外交部·情报报告") d.text = "";
  if (Array.isArray(x.options)) d.options = items(x.options, o => pick(o, "text index id selected disabled checked list icon button"));
  if ("buttons" in x) d.buttons = strings(x.buttons);
  if ("edits" in x) d.edits = items(x.edits,e=>pick(e,"index text"));
  if (Array.isArray(x.palace) && x.palace.every(Number.isSafeInteger)) d.palace = x.palace;
  return d;
}
function city(c: Row) {
  const out = pick(c, "name x y size building building_name");
  Object.assign(out, pick(c, "id index"), { food:null, shields:null, improvements:null,
    improvement_names:strings(c.improvement_names), output: null });
  if (row(c.output) && ["food","shields","trade"].every(k => Number.isSafeInteger((c.output as Row)[k])))
    out.output = pick(c.output,"food shields trade");
  return out;
}
export function visibleBoard(source: Row): Row {
  if (source.player_view !== 1) throw Error("缺少玩家视角标记");
  const out = pick(source,"ok in_game turn year human difficulty human_turn move_unit");
  Object.assign(out,pick(source,"player_view game_pid dialog_id desktop_paused background active_unit"));
  if (row(source.civ)) {
    const c = source.civ;
    const civ = pick(c,"name leader title gold tax_rate science_rate lux_rate government research research_name future_techs");
    if (Array.isArray(c.techs) && c.techs.every(Number.isSafeInteger)) civ.techs = c.techs;
    const valid = Number.isSafeInteger(c.beakers) && Number(c.beakers)>=0
      && Number.isSafeInteger(c.research_cost) && Number(c.research_cost)>0 && Number(c.beakers)<=Number(c.research_cost);
    const names = strings(c.tech_names);
    Object.assign(civ,{beakers:valid ? c.beakers : null, research_cost:valid ? c.research_cost : null,
      tech_names: names && Array.isArray(c.techs) && names.length===c.techs.length ? names : null});
    out.civ = civ;
  }
  // A partial state need not contain reports. If supplied, require the
  // complete allowlisted group before projection, including imported frames.
  if ("turn_controls" in source) {
    if (!validTurnControls(source)) throw Error("回合设置或单位菜单证据不符");
    out.turn_controls = source.turn_controls;
  }
  if ("reports" in source) {
    if (!validReports(source)) throw Error("报表字段或合计不符");
    out.reports = source.reports;
  }
  if ("cities" in source) out.cities = items(source.cities, city);
  if ("units" in source) out.units = items(source.units, u => {
    const a = pick(u,"x y type name moves_left orders veteran att def");
    Object.assign(a,pick(u,"index id home"),{role:null,hp_lost:null});
    return a;
  });
  if ("diplomacy" in source) out.diplomacy = items(source.diplomacy,d=>pick(d,"civ name status embassy"));
  if ("foreign_units" in source) out.foreign_units = items(source.foreign_units,u=>pick(u,"x y civ type name"));
  if ("foreign_cities" in source) out.foreign_cities = items(source.foreign_cities, c => {
    const known = typeof c.name === "string" && Number.isSafeInteger(c.owner);
    return { ...pick(c, "x y size"), name:known ? c.name : null, owner:known ? c.owner : null };
  });
  if ("tiles" in source) out.tiles = items(source.tiles, tile => {
    const { t, f } = tile;
    const terrain = typeof t === "number" && Number.isInteger(t) && t >= 0 && t <= 0x8f &&
      !(t & ~0x8f) && (t & 15) <= 10 ? t : null;
    return { ...pick(tile, "x y"), t:terrain,
      f:typeof f === "number" && Number.isInteger(f) && f >= 0 && f <= 255 ? f & 0xfe : null };
  }).filter(tile => tile.f !== null);
  if ("dialog" in source) out.dialog = visibleDialog(source.dialog);
  for (const [key,fields] of Object.entries({city_window:"city name modal",tax_window:"max_rate tax_rate science_rate lux_rate",notice:"title text"}))
    if (key in source) out[key] = row(source[key]) ? pick(source[key],fields) : null;
  return out;
}
/** Non-interactive frame. References are local to this picture, never the
 * game's slots, serials, process data, or identifiers for live controls. */
export function reviewBoard(source: Row): Row {
  const out = visibleBoard(source);
  for (const k of ["game_pid","dialog_id","background","desktop_paused","dialog","notice","city_window","tax_window"])
    delete out[k];
  const cities = new Map<number, number>();
  const units = new Map<number, number>();
  for (const [key, refs] of [["cities", cities], ["units", units]] as const) {
    const list = out[key];
    if (!Array.isArray(list)) continue;
    for (const [i, item] of list.entries()) {
      if (Number.isSafeInteger(item.index) && item.index >= 0) refs.set(item.index, i + 1);
      item.id = item.index = i + 1;
      if (key === "units") item.home = cities.get(item.home) ?? null;
    }
  }
  if ("active_unit" in out) out.active_unit = units.get(out.active_unit as number) ?? -1;
  return out;
}
export function reviewSession(input: unknown): Row {
  if (!row(input)) throw Error("缺少对局信息");
  const out = pick(input, "id title turn year created");
  if (row(input.identity)) out.identity = pick(input.identity, "civ leader");
  return { ...out, status: "paused", review_only: true, review_format: 2 };
}
export function visibleTurn(input: unknown): Row {
  if (!row(input) || input.player_view !== 1) throw Error("缺少玩家视角标记");
  const out = pick(input,"turn time year gold tax science lux government research techs units");
  if ("cities" in input) out.cities = items(input.cities,c=>pick(c,"name size building"));
  if ("diplomacy" in input) out.diplomacy = items(input.diplomacy,c=>pick(c,"civ name status embassy"));
  Object.assign(out,pick(input,"player_view foreign_cities"));
  if (Number.isSafeInteger(input.beakers) && Number.isSafeInteger(input.cost) &&
      Number(input.beakers) >= 0 && Number(input.cost) > 0 && Number(input.beakers) <= Number(input.cost))
    Object.assign(out,pick(input,"beakers cost"));
  return out;
}
