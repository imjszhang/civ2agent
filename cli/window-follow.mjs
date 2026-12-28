/** A window may change while the business effect remains unknown. This
 * predicate is shared by the gateway (native view) and POSIX observer (player
 * view). It never grants control, confirms the old effect or retries a write. */
import { createHash } from 'node:crypto';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const integer = n => Number.isSafeInteger(n) && n >= 0;
const digest = value => createHash('sha256').update(JSON.stringify(value, (_,v) => object(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest('hex');
export function generation(id, pid) {
  if (integer(pid) && pid > 0 && typeof id === 'string' && id.startsWith(pid+'-') &&
      /^[0-9]+-[1-9][0-9]*$/.test(id) && integer(Number(id.split('-')[1]))) return Number(id.split('-')[1]);
}

// Native reads require a real HWND for ordinary controls. The player
// projection intentionally drops it. Only tagged game pages may omit it
// on the native side. Never infer a page type from a translated caption.
export function dialogType(box, native = false) {
  if (!object(box) || box.via!=='game' || !['list','controls'].includes(box.kind)) return;
  const {window,options,film_kind:film,page_kind:page,scene,palace}=box;
  if (window!==undefined && (!integer(window) || window===0) ||
      !Array.isArray(options) || !options.some(o=>object(o) && !o.disabled) ||
      !options.every(o=>object(o) && integer(o.index) && typeof o.text==='string' && o.text.trim() &&
        (o.disabled===undefined || typeof o.disabled==='boolean')) ||
      new Set(options.map(o=>o.index)).size!==options.length) return;
  if (film===undefined && page===undefined)
    return scene===undefined && palace===undefined && (!native || window) ? box.kind : undefined;
  const only=options[0];
  if (box.kind!=='controls' || options.length!==1 || only.index!==0 ||
      Object.keys(only).some(k=>!['index','text'].includes(k)) ||
      Object.keys(box).some(k=>!['title','text','via','kind','window','options','dialog_id',
        'film_kind','page_kind','scene','palace'].includes(k)) ||
      typeof box.title!=='string' || !box.title.trim() || typeof box.text!=='string') return;
  if (page!==undefined) {
    if (film!==undefined || scene!==undefined || palace!==undefined || window!==undefined ||
        only.text!=='关闭') return;
    if (page==='pedia' || page==='intelligence' && box.text==='') return page;
    return;
  }
  if (only.text!=='继续' || !box.text.trim()) return;
  if (film==='palace') {
    if ((scene===0 || scene===1) && Array.isArray(palace) && palace.length===10 &&
        palace.every(level=>integer(level) && level<=255)) return film;
  } else if ((film==='wonder' || film==='movie') && scene===undefined && palace===undefined &&
      (!native || window)) return film;
}

export function windowSample(value, pid, native = false) {
  const {dialog_id:id, dialog, city_window:city, tax_window:tax} = value;
  const serial = generation(id, pid);
  if (!serial || value.unidentified_modal || value.desktop_paused) return;
  const lock = object(city) && city.modal === true && city.city === null && city.name === null;
  const under = object(city) && city.modal===false && (integer(city.city) || !native && city.city===null) &&
    typeof city.name==='string' && city.name.trim();
  let action, name, slot, surface;
  if (object(dialog) && (city === null || lock || under) && tax === null) {
    surface = dialogType(dialog,native);
    if (!surface || dialog.dialog_id!==undefined && dialog.dialog_id!==id) return;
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
  const signature = digest(screen);
  return {id, serial, action, name, slot, signature, surface,
    ...(surface==='list' && {list_hash:digest(Object.fromEntries(Object.entries(dialog)
      .filter(([k])=>!['dialog_id','selected','default'].includes(k))))}),
    ...(under && {under:{city:city.city,name:city.name}}),
    ...(surface==='palace' && {scene:dialog.scene,palace:[...dialog.palace]}),
    ...(native && dialog?.window && {handle:dialog.window})};
}

// The game can supersede a prompt before anyone answers it. Keep the
// unknown write separate from the latest observed target. A read is never
// proof of a write, a clear board, a save or a turn transition.
export function modalOrigin(command, value, pid, turn, native = false) {
  if (!['end-turn','activate','produce','found-city','move','goto','order','labor','revolt'].includes(command) ||
      value.dispatched !== true || value.acknowledgement !== false || value.ok !== false ||
      value.raw_ok !== false || value.error !== 'modal_open' || value.raw_error !== 'modal_open' ||
      value.effect !== 'unknown' || value.action_applied !== null || value.requires_response !== true ||
      value.turn_before !== turn || value.turn_after !== turn || value.turn_advanced !== false ||
      value.expired_dialog_id || value.record_error || value.observation_error || value.window_resolved ||
      (value.game_pid !== undefined && value.game_pid !== pid) || !value.request_id) return;
  const target = windowSample(value,pid,native);
  if (target?.action === 'respond') return target;
}

export function canLeave(target) {
  return target.surface!=='palace' || target.scene===0;
}

// An unlocked city under a menu is still visible when that menu closes.
// This ends the prompt only, never a checkpoint, pause or close-city.
export function promptEnded(before,value,pid,advanced) {
  if (!before || !canLeave(before) || value.dialog!==null || value.tax_window!==null ||
      value.unidentified_modal || value.desktop_paused || value.requires_response!==false) return false;
  const city=value.city_window;
  if (city===null) return value.dialog_id===null;
  return !advanced && !!before.under && city?.modal===false && city.name===before.under.name &&
    integer(city.city) && city.city===before.under.city && generation(value.dialog_id,pid)>before.serial;
}

function newer(before,next) {
  return next.serial>before.serial && next.id.split('-')[0]===before.id.split('-')[0];
}

function replaced(before,next,native) {
  if (!canLeave(before) || !canLeave(next) || !newer(before,next) ||
      before.under?.city!==next.under?.city || before.under?.name!==next.under?.name) return false;
  // A palace phase change needs an actual reply. A new generation on
  // another unhandled copy of the same page is not enough either.
  if (before.surface===next.surface &&
      ['palace','pedia','intelligence'].includes(before.surface)) return false;
  if (!native) return true;
  if (before.handle && next.handle) return before.handle!==next.handle;
  return before.surface!==next.surface;
}

export function currentPrompt(previous, next, native = false) {
  return !!previous && !!next && previous.action === 'respond' && next.action === 'respond' &&
    (next.id === previous.id ? next.signature === previous.signature : replaced(previous,next,native));
}

export function arrivalPrompt(before,next,native=false) {
  if (!before || !next || !canLeave(before) || !canLeave(next) || !newer(before,next)) return false;
  return next.action!=='respond' || replaced(before,next,native);
}

// The live CLI checks the specific selected part. V2 contains the two
// public states. Verify the single legal change independently on replay.
function palaceChange(before,next,part) {
  if (before.scene===0) return next.scene===1 && part===undefined &&
    before.palace.every((n,i)=>n===next.palace[i]);
  if (before.scene!==1 || next.scene!==0) return false;
  const i=next.palace.findIndex((n,j)=>n!==before.palace[j]);
  if (i<0 || next.palace.some((n,j)=>j!==i && n!==before.palace[j])) return false;
  for (let n=0;n<18;n++) {
    if (part!==undefined && part!==n) continue;
    if (n<10 ? n===i && next.palace[i]===before.palace[i]+1 :
        i===8 && next.palace[i]===(before.palace[i] | (1<<(n-10)))) return true;
  }
  return false;
}

// A recorded list selection is a different operation from confirming the
// selection. The game may keep the same window and even the same selection.
export function responsePrompt(before, next, value, native = false) {
  if (!before || !next || before.action !== 'respond' || next.action !== 'respond') return false;
  if (value.effect === 'partial' && before.surface==='list' && next.surface==='list' &&
      value.dialog?.kind === 'list' && value.action_applied === true && before.list_hash===next.list_hash &&
      before.under?.city===next.under?.city && before.under?.name===next.under?.name &&
      integer(value.dialog.selected) && value.dialog.options.some(o=>o.index===value.dialog.selected && !o.disabled) &&
      value.ok === true && value.raw_ok === true && value.dispatched === true &&
      (!native || before.handle === next.handle))
    return newer(before,next) || next.id===before.id && next.signature===before.signature;
  if (value.effect!=='applied' || value.ok!==true || value.dispatched!==true || value.action_applied!==true) return false;
  if (before.surface==='palace' && next.surface==='palace')
    return newer(before,next) && palaceChange(before,next,value.palace_part);
  return replaced(before,next,native);
}

// undefined = insufficient evidence, null = verified terminal clear board.
// One live target, with a list of still-unknown writes in execution order.
// The projected city slot may be opaque or absent; the gateway and v2 archive
// separately verify the native slot. Neither the lock nor a read is a target.
export function followWindow(previous, before, action, result, pid, turn, native = false) {
  if (!before || before.action !== action || result.game_pid !== pid ||
      result.turn_before !== turn || result.turn_after !== turn || result.turn_advanced !== false ||
      result.dispatched !== true || result.acknowledgement !== false || result.admitted === false ||
      result.record_error || result.observation_error || result.unidentified_modal || result.desktop_paused ||
      result.expired_dialog_id || typeof result.request_id !== 'string' || !result.request_id ||
      previous && (previous.target.signature !== before.signature || previous.requests.includes(result.request_id))) return;
  const cp = result.checkpoint;
  const unknown = result.effect === 'unknown';
  const city = result.city_window;
  const stackable = action === 'close-city' && city?.modal === true && city.city === null && city.name === null;
  if (unknown) {
    if (!['close-city','rates'].includes(action) || previous && !(previous.stackable && stackable) ||
        result.action_applied !== null || result.pending_action !== action ||
        result.ok !== false || result.error !== 'modal_open' || result.raw_ok !== false ||
        result.raw_error !== 'modal_open' || result.window_resolved !== (action === 'rates')) return;
  } else {
    if (!previous || result.ok !== true || result.action_applied !== true || result.pending_action || result.error ||
        !(result.raw_ok === true && result.raw_error === null ||
          result.raw_ok === false && result.raw_error === 'modal_open') ||
        !(result.effect === 'applied' || action === 'respond' && result.effect === 'partial') ||
        action === 'close-city' && result.window_resolved !== true) return;
    if (result.effect === 'applied' && canLeave(before) && result.requires_response === false &&
        // On the native path a group is still held until the gateway proves the
        // saved head. The projected client must see the actual release.
        result.recovery_required === (native && previous.requests.length > 1) &&
        result.dialog_id === null && result.dialog === null &&
        city === null && result.tax_window === null && cp?.turn === turn && cp.ok === true && cp.verified === true &&
        !cp.pending && !cp.redirected && !cp.error) return null;
  }
  if (result.requires_response !== true || result.recovery_required !== true ||
      cp?.ok !== false || cp.pending !== true || cp.verified !== false || cp.save_dispatched === true ||
      cp.redirected || cp.turn !== turn || cp.error !== 'modal_open') return;
  const target = windowSample(result, pid, native);
  if (!target) return;
  if (before.action==='respond' && target.action==='respond') {
    if (!responsePrompt(before,target,result,native)) return;
  } else if (result.effect === 'partial' || !newer(before,target) || !canLeave(before) || !canLeave(target)) return;
  const cities = previous?.cities ?? [];
  if (target.action !== 'respond' && !(target.action === 'close-city' && action === 'respond' &&
      !cities.some(c => c.name === target.name || (c.slot != null && c.slot === target.slot)))) return;
  return {
    requests: unknown ? [...(previous?.requests ?? []), result.request_id] : previous.requests,
    cities: action === 'close-city' ? [...cities, {name:before.name,slot:before.slot}] : cities,
    stackable: previous?.stackable ?? stackable, target,
  };
}
