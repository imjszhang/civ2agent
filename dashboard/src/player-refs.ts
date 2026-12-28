/** Per-instance opaque references. A number is only routable after a successful
 * observation of that owned object. Never derive it from a global slot/serial. */
type Row = Record<string,unknown>;
type Kind = "unit" | "city";
type Entry = { slot:number; serial:number; ref:number; name?:string };
const isRow = (x: unknown): x is Row => !!x && typeof x==="object" && !Array.isArray(x);
export class PlayerRefs {
  private next: number;
  private limit: number;
  constructor(generation = 0, private instance = "") {
    // Never recycle the previous segment's references, even on the same DLL.
    this.next = generation * 2 ** 24 + 1;
    this.limit = this.next + 2 ** 24;
    if (!Number.isSafeInteger(this.limit)) throw Error("引用空间耗尽");
  }
  reset(instance: string) {
    this.entries.city.clear(); this.entries.unit.clear();
    this.instance = instance;
  }
  private entries = {unit:new Map<number,Entry>(), city:new Map<number,Entry>()};
  matchesCity(ref: unknown, name: unknown, slot?: number) {
    return !!this.instance && typeof name === "string" && !!name.trim() &&
      [...this.entries.city.values()].some(e => e.ref === ref && e.name === name &&
        (slot === undefined || slot === e.slot));
  }
  input(_name:string, args:Row): Row | null {
    const result={...args};
    for (const kind of ["unit","city"] as const) {
      if (!(kind in args)) continue;
      if (!this.instance || args.instance_id !== this.instance) return null;
      const item=[...this.entries[kind].values()].find(e=>e.ref===args[kind]);
      if (!item) return null;
      result[kind]=item.slot;
    }
    return result;
  }
  private observe(kind:Kind, list:unknown[]) {
    const fresh=new Map<number,Entry>();
    for (const item of list) {
      if (!isRow(item) || !Number.isSafeInteger(item.index) || !Number.isSafeInteger(item.id))
        throw new Error("对象引用不可核实");
      const slot=item.index as number, serial=item.id as number;
      if (slot<0 || serial<=0 || fresh.has(slot)) throw new Error("无效对象引用");
      const previous=this.entries[kind].get(slot);
      if (this.next >= this.limit) throw Error("引用空间耗尽");
      const ref = previous?.serial === serial ? previous.ref : this.next++;
      fresh.set(slot, {slot, serial, ref, ...(kind === "city" && typeof item.name === "string" && {name:item.name})});
    }
    this.entries[kind]=fresh;
  }
  output(name:string, body:Row): Row {
    if (body.ok && (name==="start_game" || name==="resume_game") && typeof body.instance_id==="string"
        && body.instance_id!==this.instance) {
      this.reset(body.instance_id);
    }
    const ref=(kind:Kind,x:unknown)=>this.entries[kind].get(x as number)?.ref ?? null;
    const render=(r:Row): Row => {
      const o={...r};
      for (const k of ["city","unit"] as const) if (typeof o[k]==="number") o[k]=ref(k,o[k]);
      if (typeof o.index==="number") o.index=ref(name==="produce"?"city":"unit",o.index);
      if (typeof o.active_unit==="number") o.active_unit=ref("unit",o.active_unit) ?? -1;
      if (isRow(o.city_window)) o.city_window=render(o.city_window);
      if (isRow(o.labor_attempt)) o.labor_attempt=render(o.labor_attempt);
      if (isRow(o.dialog)) {
        const { window: _native, options, ...dialog } = o.dialog;
        const selection = typeof dialog.title === "string" && dialog.title.includes("选择现役部队");
        // Only this dialog has an independently verified link to a known unit.
        // All other choices are made by their position in the displayed list.
        if (Array.isArray(options)) dialog.options = options.map(x => {
          if (!isRow(x) || !("id" in x)) return x;
          const { id, ...choice } = x;
          return selection ? { ...choice, id:ref("unit",id) } : choice;
        });
        o.dialog = dialog;
      }
      return o;
    };
    if (body.ok && name==="state" && body.player_view===1 && this.instance) {
      for (const k of ["cities","units"] as const) {
        const list=body[k];
        if (Array.isArray(list)) this.observe(k==="cities"?"city":"unit",list);
      }
    }
    const output=render(body);
    // A partial read without this frame's unit table cannot bind the
    // selection to a player reference. Do not reuse a previous slot owner.
    if (isRow(output.turn_controls) && !Array.isArray(body.units))
      output.turn_controls={...output.turn_controls,commands:null};
    for (const k of ["cities","units"] as const) {
      const list=body[k];
      if (Array.isArray(list)) output[k]=list.map(x=>{
        if (!isRow(x)) return null;
        const id=ref(k==="cities"?"city":"unit",x.index);
        return {...x,id,index:id,...(k==="units"?{home:ref("city",x.home)}:{})};
      });
    }
    if (isRow(body.state)) output.state=this.output("recovery_state",body.state);
    return output;
  }
}
