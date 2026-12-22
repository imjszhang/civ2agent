import {test} from 'node:test';
import assert from 'node:assert/strict';
import {windowSample,currentPrompt,canLeave,responsePrompt,arrivalPrompt,dialogType,promptEnded} from '../cli/window-follow.mjs';
const box={kind:'controls',via:'game',text:'皇宫',title:'奇观',options:[{index:0,text:'继续'}]};
const palace={...box,film_kind:'palace',scene:0,palace:[1,1,0,1,0,1,4,4,0,0]};
const notice={...box,window:11,options:[{index:0,text:'确定'}]};
const page={...box,page_kind:'pedia',options:[{index:0,text:'关闭'}]};
const read=(dialog,num=1,patch={},native=true)=>windowSample({
  dialog_id:'11400-'+num,dialog,city_window:null,tax_window:null,...patch},11400,native);
const reply={ok:true,raw_ok:true,dispatched:true,action_applied:true,effect:'applied'};
test('only typed game pages may omit HWND on a native read, and the ID binds the full page',()=>{
  assert.equal(read(box),undefined);
  assert.equal(read(box,1,{},false).surface,'controls');
  assert.equal(read(notice).handle,11);
  assert.equal(read({...box,film_kind:'wonder',window:77}).surface,'wonder');
  assert.equal(read({...box,film_kind:'movie',window:77}).surface,'movie');
  assert.equal(read(page).surface,'pedia');
  assert.equal(read({...page,page_kind:'intelligence',text:''}).surface,'intelligence');
  assert.equal(read(palace).handle,undefined);
  assert.ok(currentPrompt(read(palace),read({...palace,dialog_id:'11400-1'}),true));
  for(const patch of [{window:0},{window:true},{via:'windows'},{kind:'list'},{scene:2},{scene:true},
      {palace:[0]},{palace:[...palace.palace.slice(1),256]},{options:notice.options},{buttons:[]},
      {edits:[]},{page_kind:'pedia'},{film_kind:'unknown'},{dialog_id:'1-1'}])
    assert.equal(read({...palace,...patch}),undefined,JSON.stringify(patch));
  for(const other of [{...page,window:1},{...page,page_kind:'intelligence'},{...page,film_kind:'palace'},
      {...box,film_kind:'wonder'},{...box,window:55,film_kind:'unknown'}])
    assert.equal(dialogType(other,true),undefined);
  assert.equal(read(notice,1,{tax_window:{max_rate:8}}),undefined);
  assert.equal(read(notice,1,{city_window:{modal:true,city:1,name:'北京'}}),undefined);
  assert.ok(read(notice,1,{city_window:{modal:false,city:0,name:'北京'}}));
});
test('the same surface generation is immutable, natural change cannot invent palace progress',()=>{
  const a=read(notice), b=read(palace,2), c=read({...palace,scene:1},3);
  assert.equal(currentPrompt(a,b,true),true);
  assert.equal(responsePrompt(a,b,reply,true),true);
  assert.equal(currentPrompt(b,c,true),false);
  assert.equal(currentPrompt(a,read({...notice,text:'changed'}),true),false);
  assert.equal(currentPrompt(a,read(notice,2),true),false);
  assert.equal(currentPrompt(b,read(palace,3),true),false);
  assert.equal(currentPrompt(b,read(page,3),true),true);
  assert.equal(currentPrompt(a,{...b,id:'99-2'},true),false);
  assert.equal(responsePrompt(b,c,reply,true),true);
  assert.equal(responsePrompt(b,c,{...reply,dispatched:false},true),false);
  assert.equal(canLeave(c),false);
  assert.equal(arrivalPrompt(c,read(notice,4),true),false);
  assert.equal(arrivalPrompt(b,read(notice,4),true),true);
  for(const [levels,part,valid] of [
    [[1,1,0,1,0,1,4,4,0,0],undefined,false],[[2,1,0,1,0,1,4,4,0,0],0,true],
    [[2,1,0,1,0,1,4,4,0,0],7,false],[[2,2,0,1,0,1,4,4,0,0],undefined,false],
    [[1,1,0,1,0,1,4,4,128,0],17,true],[[1,1,0,1,0,1,4,4,3,0],undefined,false]]) {
    const d=read({...palace,palace:levels},4);
    assert.equal(responsePrompt(c,d,{...reply,palace_part:part},true),valid);
    assert.equal(currentPrompt(c,d,true),false);
  }
});
test('selecting a list item never proves a different menu or a completed confirmation',()=>{
  const options=[{index:0,text:'甲'},{index:1,text:'乙',disabled:true}];
  const list={...notice,kind:'list',options};
  const old=read(list), dialog={...list,selected:0}, selected=read(dialog,2);
  const partial={...reply,dialog,effect:'partial'};
  assert.ok(responsePrompt(old,selected,partial,true));
  assert.ok(responsePrompt(selected,selected,partial,true));
  assert.equal(currentPrompt(old,selected,true),false);
  for(const next of [read(dialog),read({...dialog,window:12},2),read({...dialog,title:'other'},2),
      read({...dialog,options:[...options].reverse()},2),{...selected,id:'12-2'}])
    assert.equal(responsePrompt(old,next,partial,true),false);
  for(const diff of [{effect:'applied'},{dispatched:false},{raw_ok:false},{action_applied:false},
      {dialog:{...dialog,selected:1}},{dialog:{...dialog,selected:9}}])
    assert.equal(responsePrompt(old,selected,{...partial,...diff},true),false);
});
test('a menu may return to the same unlocked city only in the same turn',()=>{
  const city={modal:false,city:1,name:'北京'};
  const menu=read(notice,1,{city_window:city});
  const end={dialog_id:'11400-2',dialog:null,city_window:city,tax_window:null,requires_response:false};
  assert.ok(promptEnded(menu,end,11400,false));
  assert.equal(promptEnded(menu,end,11400,true),false);
  assert.equal(promptEnded(read(notice),end,11400,false),false);
  for(const patch of [{dialog_id:'11400-1'},{dialog_id:'999-2'},{city_window:{...city,city:2}},
      {city_window:{...city,name:'南京'}},{city_window:{...city,modal:true}},{tax_window:{max_rate:8}},
      {unidentified_modal:true},{requires_response:true},{desktop_paused:true}])
    assert.equal(promptEnded(menu,{...end,...patch},11400,false),false);
  const clear={...end,dialog_id:null,city_window:null};
  assert.ok(promptEnded(read(palace),clear,11400,true));
  assert.equal(promptEnded(read({...palace,scene:1}),clear,11400,true),false);
});
