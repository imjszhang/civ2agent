// One mapping for the gateway, transport and archive readers. The DLL
// checks the actual current menu again immediately before dispatch.
import { readFileSync } from 'node:fs';
const bindings = JSON.parse(readFileSync(new URL('./civ2lib/turn_commands.json',import.meta.url),'utf8'));
const exact = (x,keys) => x !== null && typeof x === 'object' && !Array.isArray(x) &&
  Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x,k));
const text = x => typeof x === 'string' && x.length > 0 && x.length < 127 && !/[\x00-\x1f]/.test(x);

export function validTurnControls(board) {
  const controls = board?.turn_controls;
  const fields = ['wait_at_turn_end','commands'];
  if (controls && Object.hasOwn(controls,'revolt')) fields.push('revolt');
  if (!exact(controls,fields) || typeof controls.wait_at_turn_end !== 'boolean') return false;
  if (controls.revolt != null && (typeof controls.revolt !== 'boolean' || board.human_turn !== true ||
      board.desktop_paused || board.dialog_id != null || board.dialog != null || board.city_window != null ||
      board.tax_window != null || (controls.revolt && board.civ?.government === 0))) return false;
  const rows = controls.commands;
  if (rows === null) return true;
  const active = board.active_unit;
  if (!Array.isArray(rows) || !rows.length || rows.length > 64 || board.human_turn !== true ||
      !Number.isSafeInteger(active) || active < 0 || board.desktop_paused || board.dialog_id != null ||
      board.dialog != null || board.city_window != null || board.tax_window != null ||
      ('units' in board && (!Array.isArray(board.units) || board.units.filter(x=>x?.index===active).length !== 1))) return false;
  const seen = new Set();
  for (const row of rows) {
    if (!exact(row,['shortcut','caption','action','enabled']) || !text(row.shortcut) || !text(row.caption) ||
        typeof row.enabled !== 'boolean') return false;
    const match = bindings.find(([key,label])=>row.shortcut===key && row.caption===label);
    if (row.action !== (match?.[2] ?? null) || seen.has(row.action)) return false;
    if (row.action !== null) seen.add(row.action);
  }
  return true;
}
