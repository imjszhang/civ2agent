/** A window may change while the business effect remains unknown. This
 * predicate is shared by the gateway (native view) and POSIX observer (player
 * view). It never grants control, confirms the old effect or retries a write. */
import { createHash } from 'node:crypto';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const integer = n => Number.isSafeInteger(n) && n >= 0;
function generation(id, pid) {
  if (integer(pid) && pid > 0 && typeof id === 'string' && id.startsWith(pid+'-') &&
      /^[0-9]+-[1-9][0-9]*$/.test(id) && integer(Number(id.split('-')[1]))) return Number(id.split('-')[1]);
}

export function windowSample(value, pid, native = false) {
  const {dialog_id:id, dialog, city_window:city, tax_window:tax} = value;
  const serial = generation(id, pid);
  if (!serial || value.unidentified_modal || value.desktop_paused) return;
  const lock = object(city) && city.modal === true && city.city === null && city.name === null;
  let action, name, slot;
  if (object(dialog) && (city === null || lock) && tax === null) {
    const {options,via,kind,window} = dialog;
    if (via !== 'game' || !['list','controls'].includes(kind) ||
        (native && !(integer(window) && window > 0)) ||
        (dialog.dialog_id !== undefined && dialog.dialog_id !== id) ||
        !Array.isArray(options) || !options.length || !options.some(o=>object(o) && !o.disabled) ||
        !options.every(o=>object(o) && integer(o.index) && typeof o.text==='string' && o.text.trim()) ||
        new Set(options.map(o=>o.index)).size !== options.length) return;
    action = 'respond';
  } else if (dialog === null && tax === null && object(city) && city.modal === true &&
      (integer(city.city) || (!native && city.city === null)) && typeof city.name === 'string' && city.name.trim()) {
    action = 'close-city';
    name = city.name;
    slot = city.city;
  } else if (dialog === null && city === null && object(tax) && integer(tax.max_rate) && tax.max_rate <= 10) {
    action = 'rates';
  } else return;
  // The menu adds a redundant nested ID. The snapshot can omit it.
  const screen = [id, dialog && {...dialog,dialog_id:id}, city, tax];
  const signature = createHash('sha256').update(JSON.stringify(screen, (_,v) => object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest('hex');
  return {id, serial, action, name, slot, signature,
    ...(native && action === 'respond' && {handle:dialog.window})};
}

// The game can supersede a prompt before anyone answers it. Keep the
// unknown write separate from the latest observed target. A read is never
// proof of a write, a clear board, a save or a turn transition.
export function modalOrigin(command, value, pid, turn, native = false) {
  if (!['end-turn','activate','produce','found-city','move','goto','order','revolt'].includes(command) ||
      value.dispatched !== true || value.acknowledgement !== false || value.ok !== false ||
      value.raw_ok !== false || value.error !== 'modal_open' || value.raw_error !== 'modal_open' ||
      value.effect !== 'unknown' || value.action_applied !== null || value.requires_response !== true ||
      value.turn_before !== turn || value.turn_after !== turn || value.turn_advanced !== false ||
      value.expired_dialog_id || value.record_error || value.observation_error || value.window_resolved ||
      (value.game_pid !== undefined && value.game_pid !== pid) || !value.request_id) return;
  const target = windowSample(value,pid,native);
  if (target?.action === 'respond') return target;
}

export function currentPrompt(previous, next, native = false) {
  return !!previous && !!next && previous.action === 'respond' && next.action === 'respond' &&
    (next.id === previous.id ? next.signature === previous.signature :
      next.serial > previous.serial && next.id.split('-')[0] === previous.id.split('-')[0] &&
      (!native || !!previous.handle && !!next.handle && previous.handle !== next.handle));
}

// A recorded list selection is a different operation from confirming the
// selection. The game may keep the same window and even the same selection.
export function responsePrompt(before, next, value, native = false) {
  if (!before || !next || before.action !== 'respond' || next.action !== 'respond') return false;
  if (value.effect === 'partial' && value.dialog?.kind === 'list' && value.action_applied === true &&
      value.ok === true && value.raw_ok === true && value.dispatched === true &&
      (!native || before.handle === next.handle) && next.serial >= before.serial)
    return next.id !== before.id || next.signature === before.signature;
  return next.id !== before.id && currentPrompt(before,next,native);
}

// undefined = insufficient evidence, null = terminal clear board, object =
// exactly one new target. The earlier unknown remains pending until null.
export function followWindow(previous, before, action, result, pid, turn, native = false) {
  if (!before || before.action !== action || result.game_pid !== pid ||
      result.turn_before !== turn || result.turn_after !== turn || result.turn_advanced !== false ||
      result.dispatched !== true || result.acknowledgement !== false || result.admitted === false ||
      result.record_error || result.unidentified_modal || result.desktop_paused || result.expired_dialog_id ||
      typeof result.request_id !== 'string' || !result.request_id) return;
  const cp = result.checkpoint;
  if (!previous) {
    if (!['close-city','rates'].includes(action) || result.effect !== 'unknown' ||
        result.action_applied !== null || result.pending_action !== action ||
        result.ok !== false || result.error !== 'modal_open' || result.raw_ok !== false ||
        result.raw_error !== 'modal_open' || result.window_resolved !== (action === 'rates')) return;
  } else {
    if (previous.target.signature !== before.signature || previous.request === result.request_id ||
        result.ok !== true || result.action_applied !== true || result.pending_action || result.error ||
        !(result.raw_ok === true && result.raw_error === null ||
          result.raw_ok === false && result.raw_error === 'modal_open') ||
        !(result.effect === 'applied' || action === 'respond' && result.effect === 'partial') ||
        action === 'close-city' && result.window_resolved !== true) return;
    if (result.requires_response === false && result.recovery_required === false &&
        result.dialog_id === null && result.dialog === null && result.city_window === null &&
        result.tax_window === null && cp?.turn === turn && cp.ok === true && cp.verified === true &&
        !cp.pending && !cp.redirected && !cp.error) return null;
  }
  if (result.requires_response !== true || result.recovery_required !== true ||
      cp?.ok !== false || cp.pending !== true || cp.verified !== false ||
      cp.turn !== turn || cp.error !== 'modal_open') return;
  const target = windowSample(result, pid, native);
  if (!target || target.serial <= before.serial) return;
  const original = previous?.original ?? before;
  if (target.action !== 'respond' && !(target.action === 'close-city' && action === 'respond' &&
      original.name !== target.name && (original.slot == null || target.slot == null || original.slot !== target.slot))) return;
  return { request: previous?.request ?? result.request_id, original, target };
}
