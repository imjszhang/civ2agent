"""Synthetic late-game stress. Real loopback pack, Node client and Python worker only."""
import argparse
from hashlib import sha256
import json
import math
import os
from pathlib import Path
from statistics import median
import sys
import tempfile
from time import perf_counter

from sync_bench import HERE, check, reader, server
from synthetic_archive import Fixture, encode, digest


def stats(values):
    return dict(n=len(values), median=median(values), p95=sorted(values)[math.ceil(.95*len(values))-1],
                maximum=max(values), total=sum(values))


def storage(root):
    sizes = [p.stat().st_size for p in root.rglob('*') if not p.is_symlink() and p.is_file()]
    return dict(files=len(sizes), bytes=sum(sizes))


def publish(f):
    """Simulate the writer's size hint, outside the measured read."""
    f.flush()
    index = dict(v=1, id='sample', head=json.loads(f.files['executions/head.json']),
                 sizes={n:len(b) for n,b in f.files.items() if n.startswith('executions/T')})
    (f.root.parent/'.turn-sample.index').write_bytes(encode(index))


def case(repo, lifecycle, turn, actions, count):
    archive = lifecycle.archive
    timeline = sha256()
    samples, versions = [], []
    with tempfile.TemporaryDirectory(prefix='synthetic-archive-') as d:
        home = Path(d).resolve()
        local = home/'client'
        f = Fixture(home/'games'/'sample', turn, actions)
        # A changed file and the earlier execution prefix are both visible to the server.
        with server(repo, f.root) as (url, drain), reader(repo, lifecycle, url, local, True, True) as sync:
            def step(phase, verify=True):
                publish(f)
                start = perf_counter()
                receipt = sync(f.payload(phase))
                ms = (perf_counter()-start)*1000
                item, = drain()
                check(item['delta_request'] == (phase in ('record','checkpoint')), 'unexpected transport')
                check(receipt['id']=='sample' and receipt['turn']==f.turn and
                      receipt['executions']['seq']==f.seq and receipt['executions']['hash']==f.head and
                      receipt['files']==len(f.files) and receipt['status']==f.game['status'], 'receipt')
                meta = json.loads((local/'games'/'sample').resolve().parent.joinpath('manifest.json').read_bytes())
                check(meta['files']==archive.manifest(f.files) and not meta['retained'], 'source changed')
                timeline.update(json.dumps([phase,f.turn,f.head,meta['files']],sort_keys=True).encode())
                if verify:
                    check(archive.read_version(local,'sample')==(meta,f.files),'independent verification')
                    versions.append((receipt['version'],digest(encode(sorted(meta['files'].items())))))
                return dict(ms=ms, **item)
            initial = step('start_game')
            before = storage(local)
            for i in range(1,count+1):
                f.act()
                samples.append(step('record', i <= 9 or i == count or i%100 == 0))
                if i%100==0:
                    print(f'T{turn} {i}/{count}', file=sys.stderr, flush=True)
            after = storage(local)
            f.act(advance=True)
            checkpoint = step('checkpoint')
            f.checkpoint(pause=True)
            close = step('close_game')
            final = step('final')
            for name, fingerprint in versions:
                path = local/'games'/'.versions'/'sample'/name/'data'
                meta, files = archive._read_data(path,'sample')
                check(digest(encode(sorted(archive.manifest(files).items())))==fingerprint, 'historical mismatch')
            check(archive.verify(local,'sample')['executions']['hash']==f.head, 'bad final proof')
        values=[s['ms'] for s in samples]
        groups={str(n):stats([sum(values[i:i+n]) for i in range(0,count-n+1,n)]) for n in (3,5)}
        return dict(turn=turn, actions=actions, count=count, timeline=timeline.hexdigest(), rechecks=len(versions),
                    start_ms=initial['ms'], record_ms=stats(values), first9_ms=values[:9], groups_ms=groups,
                    checkpoint_ms=checkpoint['ms'], close_game_ms=close['ms'], final_ms=final['ms'],
                    growth={k:after[k]-v for k,v in before.items()}, samples=samples)


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--repo', type=Path, default=HERE.parents[1])
    ap.add_argument('--count', type=int, default=1000)
    ap.add_argument('--late-only', action='store_true', help='repeat just T101 and T233')
    ap.add_argument('--compare', type=Path)
    opts=ap.parse_args()
    repo=opts.repo.resolve(strict=True)
    check(opts.count>=9,'need at least nine ordinary calls')
    sys.path.insert(0,str(repo/'cli'))
    import civ2lifecycle
    cases = [(101,800,30), (233,1856,30)]
    if not opts.late_only:
        cases.append((100,545,opts.count))
    result=[case(repo,civ2lifecycle,*x) for x in cases]
    if opts.compare:
        old=json.loads(opts.compare.read_text())
        if opts.late_only:
            old=[item for item in old if item['turn'] in (101,233)]
        for a,b in zip(old,result,strict=True):
            check(all(a[k]==b[k] for k in ('turn','actions','count','timeline','rechecks')), 'different proof')
    print(json.dumps(result))


if __name__=='__main__':
    os.umask(0o077)
    main()
