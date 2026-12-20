// The same closed public report contract is used by the Windows gateway
// and by the standalone Mac client, before a state can reach the agent.
export const metrics = Object.freeze([
  'approval','population','gnp','manufactured_goods','land_area','literacy','disease',
  'pollution','life_expectancy','family_size_tenths','military_service','daily_income','productivity'
]);
const exact = (x, keys) => x !== null && typeof x === 'object' && !Array.isArray(x) &&
  Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x,k));
const int = (x,lo=0,hi=2147483647) => Number.isSafeInteger(x) && x >= lo && x <= hi;
const optional = (x,valid) => x === null || valid(x);

function score(s,turn) {
  return exact(s,['total','people','technology','peace','pollution','barbarians']) &&
    int(s.people,0,65535) && int(s.technology,0,560) && s.technology%20===0 &&
    optional(s.peace,n=>turn>=200 && int(n,1,100)) &&
    optional(s.pollution,n=>int(n,-655350,-10) && n%10===0) &&
    [-50,-25,0,25].includes(s.barbarians) &&
    s.total===Math.max(0,s.people+s.technology+(s.peace??0)+(s.pollution??0)+s.barbarians);
}

function demographics(d) {
  return exact(d,metrics) && metrics.every(k => {
    const m = d[k];
    return exact(m,['value','rank']) && int(m.value) && int(m.rank,1,7);
  });
}

function finance(f,cities,cost) {
  if (!exact(f,['income','science','expense','balance','turns_per_advance','cities','maintenance']) ||
      !Array.isArray(f.cities) || f.cities.length>256 || !Array.isArray(f.maintenance) || f.maintenance.length>34 ||
      (cities!==undefined && (!Array.isArray(cities) || f.cities.length!==cities.length))) return false;
  let income=0, science=0, expense=0;
  const seen = new Set();
  for (const [i,row] of f.cities.entries()) {
    if (!exact(row,['x','y','disorder','gold','science']) || !int(row.x) || !int(row.y) ||
        typeof row.disorder!=='boolean') return false;
    const key = [row.x,row.y].join(',');
    if (seen.has(key) || (cities && (cities[i]?.x!==row.x || cities[i]?.y!==row.y))) return false;
    seen.add(key);
    if (row.disorder) {
      if (row.gold!==null || row.science!==null) return false;
    } else {
      if (!int(row.gold,0,32767) || !int(row.science,0,32767)) return false;
      income+=row.gold;
      science+=row.science;
    }
  }
  const counts = new Map();
  for (const row of f.maintenance) {
    if (!exact(row,['name','count','cost']) || typeof row.name!=='string' || !row.name.trim() ||
        row.name.includes('\ufffd') || !int(row.count,1,f.cities.length) ||
        !int(row.cost,0,255*row.count) || row.cost%row.count) return false;
    counts.set(row.name,(counts.get(row.name)??0)+row.count);
    expense+=row.cost;
  }
  if (cities?.every(c=>Array.isArray(c?.improvement_names))) {
    for (const city of cities) for (const name of city.improvement_names) {
      if (!counts.get(name)) return false;
      counts.set(name,counts.get(name)-1);
    }
    if ([...counts.values()].some(Boolean)) return false;
  }
  return f.income===income && f.science===science && f.expense===expense && f.balance===income-expense &&
    int(f.turns_per_advance,1,65535) && (cost==null || f.turns_per_advance===Math.ceil(cost/Math.max(1,science)));
}

const amounts = ['food','food_consumed','shields','support_shields','trade','corruption',
  'effective_trade','tax','luxuries','science'];
const roles = ['happy','content','unhappy','very_unhappy','entertainers','taxmen','scientists'];
const position = r => int(r.x,0,32767) && int(r.y,0,32767) && (r.x+r.y)%2===0;
const coordinate = r => r.x+','+r.y;

// The refreshed city display is independent of F1/F5 cached amounts. Only
// compare identities and disorder across reports. Never "fix" a discrepancy.
function economy(e, ledger) {
  return exact(e,[...amounts,'food_surplus','net_shields','disorder']) &&
    amounts.every(k=>int(e[k],0,32767)) && typeof e.disorder==='boolean' &&
    (!ledger || e.disorder===ledger.disorder) &&
    e.food_surplus===e.food-e.food_consumed && e.net_shields===e.shields-e.support_shields &&
    e.effective_trade===e.trade-e.corruption;
}

function stock(s) {
  return exact(s,['icons','full']) && typeof s.full==='boolean' &&
    (s.icons===null || (!s.full && int(s.icons,0,99)));
}

function worked(list, city, explored) {
  if (!Array.isArray(list) || list.length<1 || list.length>Math.min(21,city.size+1)) return false;
  if (city.citizens && list.length!==1+city.size-
    city.citizens.entertainers-city.citizens.scientists-city.citizens.taxmen) return false;
  if (!Array.isArray(city.unworked_tiles) || list.length+city.unworked_tiles.length>21) return false;
  const seen=new Set();
  for (const [i,t] of [...list,...city.unworked_tiles].entries()) {
    if (i<list.length) {
      if (!exact(t,['x','y','center','food','shields','trade']) ||
          t.center!==(t.x===city.x && t.y===city.y) ||
          !['food','shields','trade'].every(k=>int(t[k],0,255))) return false;
    } else if (!exact(t,['x','y','outlined']) || typeof t.outlined!=='boolean' ||
               (t.x===city.x && t.y===city.y)) return false;
    if (!position(t) || seen.has(coordinate(t)) || (explored && !explored.has(coordinate(t)))) return false;
    // The world may wrap horizontally. No map width is disclosed.
    const dy=Math.abs(city.y-t.y), dx=Math.abs(city.x-t.x);
    if (dy>3 || Math.min(dx,1+Math.min(city.x,t.x))>Math.min(3,4-dy)) return false;
    seen.add(coordinate(t));
  }
  return seen.has(coordinate(city));
}

function management(m, board) {
  const {cities,tiles}=board, ledger=board.reports.finance?.cities;
  if (!exact(m,['turn','cities']) || m.turn!==board.turn || !Array.isArray(m.cities) ||
      m.cities.length>256 || (cities!==undefined && (!Array.isArray(cities) || cities.length!==m.cities.length)) ||
      (ledger && ledger.length!==m.cities.length) || (tiles!==undefined &&
        (!Array.isArray(tiles) || tiles.some(t=>!t || !position(t))))) return false;
  const seen=new Set(), explored=tiles && new Set(tiles.map(coordinate));
  for (const [i,r] of m.cities.entries()) {
    if (!exact(r,['x','y','size','economy','citizens','grain','production','worked_tiles','unworked_tiles','wonders']) ||
        !position(r) || !int(r.size,1,127) || seen.has(coordinate(r)) ||
        (cities && (cities[i]?.x!==r.x || cities[i]?.y!==r.y || cities[i]?.size!==r.size)) ||
        (ledger && (ledger[i].x!==r.x || ledger[i].y!==r.y))) return false;
    seen.add(coordinate(r));
    if (!optional(r.economy,e=>economy(e,ledger?.[i])) ||
        !optional(r.citizens,p=>exact(p,roles) && roles.every(k=>int(p[k],0,127)) &&
          roles.reduce((n,k)=>n+p[k],0)===r.size) ||
        !optional(r.grain,stock) || !optional(r.production,stock) ||
        (r.worked_tiles===null ? r.unworked_tiles!==null : !worked(r.worked_tiles,r,explored)) ||
        !optional(r.wonders,w=>Array.isArray(w) && w.length<=28 &&
          w.every(s=>typeof s==='string' && s.trim() && !s.includes('\ufffd')))) return false;
  }
  return true;
}

export function validReports(board) {
  const r=board?.reports;
  if (!exact(r,['score','demographics','finance','city_management'])) return false;
  if (Object.values(r).every(x=>x===null)) return true;
  return board.human_turn===true && int(board.turn,1) && int(board.human,1,7) && !board.desktop_paused &&
    ['dialog','dialog_id','city_window','tax_window'].every(k=>board[k]==null) &&
    optional(r.score,s=>score(s,board.turn)) && optional(r.demographics,demographics) &&
    optional(r.finance,f=>finance(f,board.cities,board.civ?.research_cost)) &&
    optional(r.city_management,m=>management(m,board));
}
