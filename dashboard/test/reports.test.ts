import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { visibleBoard, reviewBoard } from '../src/visible.js';
import { validReports } from '../../cli/reports.mjs';

function sample() {
  const data = readFileSync(new URL('../../tests/fixtures/national_reports.json', import.meta.url), 'utf8');
  return {player_view:1,in_game:true,turn:233,human_turn:true,human:5,desktop_paused:false,
    civ:{research_cost:10,beakers:0}, cities:[
      {x:2,y:2,improvement_names:['皇宫','图书馆']}, {x:4,y:2,improvement_names:['图书馆']}],
    reports:JSON.parse(data)};
}

test('reports survive the player view, partial queries and review without exposing a different row',()=>{
  const b=sample();
  assert.deepEqual(visibleBoard(b).reports,b.reports);
  assert.deepEqual(reviewBoard(b).reports,b.reports);
  const {cities,civ,...partial}=b;
  assert.deepEqual(visibleBoard(partial).reports,b.reports);
  for(const k of ['score','demographics','finance']) {
    const a=sample();
    a.reports[k]=null;
    assert.deepEqual(visibleBoard(a).reports,a.reports);
  }
});

test('a malformed or hidden field fails closed before rendering or forwarding',()=>{
  const changes: ((b:ReturnType<typeof sample>)=>void)[]=[
    b=>{b.reports.finance.cities[0].secret='unseen';},
    b=>{b.reports.score.peace=0;},
    b=>{b.reports.score.total=73;},
    b=>{b.reports.demographics.approval.rank=false;},
    b=>{b.reports.demographics.approval.owner=2;},
    b=>{b.reports.demographics.approval.rank=8;},
    b=>{delete b.reports.demographics.approval;},
    b=>{b.reports.demographics.family_size_tenths.value=2.5;},
    b=>{b.reports.finance.cities.reverse();},
    b=>{b.reports.finance.cities[1].gold=0;},
    b=>{b.reports.finance.maintenance[0].count=2;},
    b=>{b.reports.finance.turns_per_advance=1;},
    b=>{b.reports.finance.balance=3;},
    b=>{b.reports.finance.income=true;},
    b=>{b.desktop_paused=true;},
    b=>{b.human_turn=false;},
  ];
  for(const mutate of changes) {
    const b=sample();
    mutate(b);
    assert.equal(validReports(b),false);
    assert.throws(()=>visibleBoard(b),/报表/);
    assert.throws(()=>reviewBoard(b),/报表/);
  }
});

function citySample() {
  const b=sample();
  const table=JSON.parse(readFileSync(new URL('../../tests/fixtures/city_management.json',import.meta.url),'utf8'));
  b.reports.city_management=table;
  return {...b,cities:b.cities.map(c=>({...c,size:2,name:'同名'})),
    tiles:[[2,2],[4,2],[1,3],[3,1]].map(([x,y])=>({x,y,t:null,f:0}))};
}

test('the refreshed display and the saved ledger can differ on the same board',()=>{
  const b=citySample(), m=b.reports.city_management;
  assert.equal(validReports(b),true);
  assert.equal(m.cities[0].economy.science,4);
  assert.equal(b.reports.finance.cities[0].science,3);
  assert.equal(m.cities[1].economy.food_surplus,-2);
  assert.deepEqual(visibleBoard(b).reports,b.reports);
  assert.deepEqual(reviewBoard(b).reports,b.reports);
  const {tiles,cities,...partial}=b;
  assert.equal(validReports(partial),true);
  assert.equal(validReports({...b,tiles:[]}),false);
  assert.equal(validReports({...b,tiles:[...tiles,null]}),false);
  assert.equal(validReports({...b,tiles:[...tiles,{x:'2',y:2}]}),false);
  assert.equal(validReports({...b,turn:234}),false);
  assert.equal(validReports({...b,city_window:{name:'同名'}}),false);
  assert.equal(validReports({...b,dialog_id:7}),false);
  assert.equal(validReports({...b,tiles:tiles.slice(0,3)}),false);
  assert.equal(validReports({...b,cities:cities.reverse()}),false);
});

test('untrusted city fields cannot enter a review or player response',()=>{
  type Table=ReturnType<typeof citySample>['reports']['city_management'];
  const bad: ((r:Table)=>void)[]=[
    t=>t.cities.reverse(), t=>t.cities.pop(), t=>{t.extra=true;},
    t=>{t.cities[0].economy.net_shields=false;},t=>{t.cities[0].economy.disorder=true;},
    t=>{t.cities[0].economy.corruption++;},t=>{t.cities[0].economy.food_surplus--;},
    t=>{t.cities[0].citizens.content++;},t=>{t.cities[0].citizens.hidden=1;},
    t=>{t.cities[1].grain.icons=1;},t=>{t.cities[1].production={raw:5};},
    t=>{t.cities[0].worked_tiles[1].owner=2;},t=>{t.cities[0].worked_tiles[0].center=false;},
    t=>{t.cities[0].unworked_tiles[0].yield=3;},t=>{t.cities[0].unworked_tiles.push({x:2,y:2,outlined:false});},
    t=>{t.cities[1].wonders=[{}];}
  ];
  for(const mutate of bad) {
    const b=citySample();
    mutate(b.reports.city_management);
    assert.equal(validReports(b),false);
    assert.throws(()=>visibleBoard(b));
    assert.throws(()=>reviewBoard(b));
  }
});
