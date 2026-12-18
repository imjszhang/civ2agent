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
