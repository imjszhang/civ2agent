import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { packGame, unzipFiles } from "../src/pack.js";
import { PlayerRefs } from "../src/player-refs.js";
import { reviewBoard, visibleBoard } from "../src/visible.js";

function sample(secret: string) {
  return {
    ok: true, player_view:1, turn:4, active_unit:912, background:true, game_pid:6777,
    cities:[{id:792,index:42,name:"A",output:{food:0,shields:1,trade:2,secret},improvements:secret,improvement_names:[]}],
    units:[{id:1000,index:912,home:42,hp_lost:secret,role:secret,hidden:secret}],
    foreign_units:[{x:1,y:1,name:"A",orders:secret,automated:secret,hp_lost:secret}],
    foreign_cities:[{x:1,y:1,name:null,owner:null,size:2,building:secret}],
    civ:{techs:[3,5],tech_names:["A","A"],beakers:0,research_cost:10,secret},
    tiles:[{x:0,y:0,t:null,f:0,secret}],dialog:{title:"A",intel:{secret},options:[{text:"OK",secret}]},
    leases:{secret}, metadata:secret
  };
}

test("hidden metadata cannot change the player view, including dialogs and nullable values", () => {
  assert.deepEqual(visibleBoard(sample("first")),visibleBoard(sample("second")));
  const a = reviewBoard(sample("hidden"));
  assert.equal(JSON.stringify(a).includes("hidden"),false);
  assert.deepEqual(a.civ,{techs:[3,5],tech_names:["A","A"],beakers:0,research_cost:10});
  assert.throws(() => reviewBoard({...sample("hidden"),player_view:0}), /玩家视角/);
});

test("refs cannot outlive ownership, serial changes, or a reload, and a partial view keeps other refs", () => {
  const refs = new PlayerRefs();
  refs.output("start_game",{ok:true,instance_id:"one"});
  const state = () => refs.output("state",visibleBoard(sample("hidden")));
  const unit = state().active_unit;
  const city = (state().cities as {index:number}[])[0].index;
  assert.notEqual(unit,912);
  assert.notEqual(city,42);
  assert.equal((state().units as {home:number}[])[0].home,city);
  const key = {unit,instance_id:"one"};
  const selection = refs.output("dialog",{dialog:{title:"选择现役部队",options:[{id:912},{id:980}]}});
  assert.deepEqual(selection.dialog,{title:"选择现役部队",options:[{id:unit},{id:null}]});
  assert.deepEqual(refs.output("dialog",{dialog:{window:771,title:"选择单位",options:[{id:912,index:0}]}}).dialog,
    {title:"选择单位",options:[{index:0}]});
  assert.deepEqual(refs.output("dialog",{dialog:{title:"请选择现役部队",options:[{id:912}]}}).dialog,
    {title:"请选择现役部队",options:[{id:unit}]});
  refs.output("state",{ok:true,player_view:1,turn:5});
  assert.equal(refs.input("move",key)?.unit,912);
  assert.equal(refs.input("move",{...key, unit:980}),null);
  refs.output("state",{ok:true,player_view:1,units:[{index:912,id:1001}]});
  assert.equal(refs.input("move",key),null);
  const newer = state().active_unit;
  assert.notEqual(unit,newer);
  refs.output("state",{ok:true,player_view:1,units:[]});
  assert.equal(refs.input("move",{...key,unit:newer}),null);
  const last = state().active_unit;
  refs.output("resume_game",{ok:true,instance_id:"two"});
  const current = state().active_unit;
  assert.notEqual(current,last);
  assert.equal(refs.input("move",{unit:last,instance_id:"two"}),null);
  assert.equal(refs.input("move",{unit:current,instance_id:"one"}),null);
});

test("public pack reprojects compressed snapshots, summaries, identity and frame-local relationships", async () => {
  const dir = await mkdtemp(path.join(tmpdir(),"public-"));
  try {
    await mkdir(path.join(dir,"snapshots"));
    await mkdir(path.join(dir,"executions"));
    await writeFile(path.join(dir,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
    const secret = "HIDDEN";
    await writeFile(path.join(dir,"snapshots","T0004.json.gz"),gzipSync(JSON.stringify(sample(secret))));
    await writeFile(path.join(dir,"turns.jsonl"),JSON.stringify({player_view:1,turn:4,cities:[{name:"A",secret}],secret}));
    await writeFile(path.join(dir,"session.json"),JSON.stringify({id:"demo",lifecycle:1,turn_records:2,record_mode:"generic",title:{secret},identity:{leader:"A",civ:{secret}},secret}));
    const files = unzipFiles((await packGame(dir,true)).zip);
    assert.equal(files.length,3);
    for (const f of files) {
      const packed = f.name.endsWith(".gz") ? gunzipSync(f.data) : f.data;
      assert.doesNotMatch(packed.toString(),/HIDDEN|912|1000|792|6777|game_pid|dialog|background/);
      if (f.name.endsWith(".gz")) {
        const data = JSON.parse(packed.toString());
        assert.equal(data.active_unit,data.units[0].index);
        assert.equal(data.units[0].home,data.cities[0].index);
        assert.deepEqual(data.cities[0].output,{food:0,shields:1,trade:2});
        assert.deepEqual(data.cities[0].improvement_names,[]);
        assert.deepEqual(reviewBoard(data),data);
      }
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("unit menu evidence follows the visible selection without exposing an id", () => {
  const command = {caption:"设防(F)",shortcut:"f",action:"fortify",enabled:false};
  const other = {caption:"建立要塞(F)",shortcut:"f",action:null,enabled:true};
  const controls = {wait_at_turn_end:true,commands:[command,other]};
  const input = {...sample("hidden"),dialog:null,human_turn:true,turn_controls:controls};
  const review = reviewBoard(input);
  assert.equal(review.active_unit,1);
  assert.deepEqual(review.turn_controls,controls);
  const refs = new PlayerRefs();
  refs.output("start_game",{ok:true,instance_id:"one"});
  const state = refs.output("state",visibleBoard(input));
  assert.notEqual(state.active_unit,input.active_unit);
  assert.deepEqual(state.turn_controls,controls);
  const {units: _units,...partial} = input;
  assert.deepEqual(refs.output("state",visibleBoard(partial)).turn_controls,{...controls,commands:null});
  for (const commands of [[command,command], [{...other,action:"fortify"}], [{...command,id:41}],
    [{...command,enabled:1}], [{...command,caption:{secret:true}}], []])
    assert.throws(()=>visibleBoard({...input,turn_controls:{...controls,commands}}),/单位菜单/);
  assert.throws(()=>visibleBoard({...input,active_unit:-1}),/单位菜单/);
  assert.throws(()=>visibleBoard({...input,dialog:{}}),/单位菜单/);
});
