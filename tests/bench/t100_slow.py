"""Real wall-clock injections on synthetic loopback only. No action or model RPC."""
import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
import tempfile
from time import perf_counter, sleep
from unittest.mock import patch
from sync_bench import HERE, check, server
from synthetic_archive import Fixture, digest, encode


def run(repo, life, phase, delay):
    arc = life.archive
    cache = arc.SyncCache()
    with tempfile.TemporaryDirectory(prefix='t100-delay-') as d:
        local = Path(d).resolve()/'client'
        f = Fixture(local.parent/'games'/'sample', 100, 545)
        with server(repo,f.root) as (url,drain):
            def sync(name):
                start=perf_counter()
                receipt=life.sync(url,'synthetic-sync',f.payload(name),local,'loopback',cache=cache)
                ms=(perf_counter()-start)*1000
                event,=drain()
                check(receipt['executions']['hash']==f.head and event['delta_request']==(name=='record'),
                      'different execution or transfer')
                check(arc.read_version(local,'sample')[1]==f.files,'different local proof')
                return round(ms,3)
            sync('start_game')
            calls=0
            def wrap(fn):
                def wait(*args,**kw):
                    nonlocal calls
                    calls+=1
                    sleep(delay/1000)
                    return fn(*args,**kw)
                return wait
            times=[]
            with ExitStack() as ctx:
                if phase=='store':
                    ctx.enter_context(patch.object(arc,'_store_version_file',wrap(arc._store_version_file)))
                    if hasattr(arc,'archive_store'):
                        ctx.enter_context(patch.object(arc.archive_store,'append',wrap(arc.archive_store.append)))
                else:
                    ctx.enter_context(patch.object(arc,'fetch',wrap(arc.fetch)))
                for _ in range(9):
                    f.act()
                    f.flush()
                    times.append(sync('record'))
            f.checkpoint(pause=True)
            f.flush()
            sync('close_game')
            sync('final')
            return dict(phase=phase,delay_ms=delay,injections=calls,times_ms=times,last3_ms=sum(times[-3:]),
                        total_ms=sum(times),final=digest(encode(sorted(arc.manifest(f.files).items()))))


if __name__=='__main__':
    os.umask(0o077)
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--repo',type=Path,default=HERE.parents[1])
    ap.add_argument('--compare',type=Path)
    args=ap.parse_args()
    repo=args.repo.resolve(strict=True)
    sys.path.insert(0,str(repo/'cli'))
    import civ2lifecycle
    out=[run(repo,civ2lifecycle,k,ms) for k,ms in [('store',2),('fetch',250)]]
    if args.compare:
        for baseline,item in zip(json.loads(args.compare.read_text()),out,strict=True):
            check(all(baseline[k]==item[k] for k in ('phase','delay_ms','final')),'different baseline')
    print(json.dumps(out))
