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
  if (cities?.every(c=>Array.isArray(c.improvement_names))) {
    for (const city of cities) for (const name of city.improvement_names) {
      if (!counts.get(name)) return false;
      counts.set(name,counts.get(name)-1);
    }
    if ([...counts.values()].some(Boolean)) return false;
  }
  return f.income===income && f.science===science && f.expense===expense && f.balance===income-expense &&
    int(f.turns_per_advance,1,65535) && (cost==null || f.turns_per_advance===Math.ceil(cost/Math.max(1,science)));
}

export function validReports(board) {
  const r=board?.reports;
  if (!exact(r,['score','demographics','finance'])) return false;
  if (Object.values(r).every(x=>x===null)) return true;
  return board.human_turn===true && int(board.turn,1) && int(board.human,1,7) && !board.desktop_paused &&
    ['dialog','dialog_id','city_window','tax_window'].every(k=>board[k]==null) &&
    optional(r.score,s=>score(s,board.turn)) && optional(r.demographics,demographics) &&
    optional(r.finance,f=>finance(f,board.cities,board.civ?.research_cost));
}
