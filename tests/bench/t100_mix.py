"""Rotate four real loopback client/packer pairs over the same nine synthetic records."""
import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

from sync_bench import HERE, check, reader, server
from synthetic_archive import Fixture, digest, encode
from t100_bench import publish, stats


def run(base, candidate, archive):
    with TemporaryDirectory(prefix='mix-') as d, ExitStack() as stack:
        home = Path(d).resolve()
        fixture = Fixture(home/'games'/'sample', 100, 545)
        publish(fixture)
        # All four packers are readers. A single fixture advances only after
        # each client has verified the same sequence and logical inventory.
        pairs = [('before', base, base), ('server', base, candidate),
                 ('client', candidate, base), ('both', candidate, candidate)]
        clients = {}
        rows = {key: [] for key, _, _ in pairs}
        for key, mac, host in pairs:
            url, drain = stack.enter_context(server(host, fixture.root))
            local = home/key/'archive'
            local.parent.mkdir()
            sync = stack.enter_context(reader(mac, None, url, local, True, True))
            clients[key] = local, sync, drain

        def step(phase, index):
            keys = list(clients)
            for key in keys[index % 4:]+keys[:index % 4]:
                local, sync, drain = clients[key]
                payload = fixture.payload(phase)
                start = perf_counter()
                receipt = sync(payload)
                ms = (perf_counter()-start)*1000
                event, = drain()
                check(receipt['executions']['seq']==fixture.seq and receipt['executions']['hash']==fixture.head
                      and receipt['turn']==fixture.turn and receipt['id']=='sample'
                      and event['delta_response']==(phase=='record'), 'receipt or transfer')
                check(archive.read_version(local,'sample')[1]==fixture.files, 'different local bytes')
                if phase=='record':
                    rows[key].append(dict(ms=ms, pack_ms=event['pack_ms']))

        step('start_game',0)
        for i in range(9):
            fixture.act()
            publish(fixture)
            step('record',i)
        fixture.checkpoint(pause=True)
        publish(fixture)
        step('close_game',0)
        step('final',0)
        return dict(final=digest(encode(sorted(archive.manifest(fixture.files).items()))),
                    results={key:dict(record_ms=stats([v['ms'] for v in items]),
                                      pack_ms=stats([v['pack_ms'] for v in items]),
                                      samples=items) for key,items in rows.items()})


if __name__=='__main__':
    os.umask(0o077)
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('baseline',type=Path)
    args=ap.parse_args()
    root=HERE.parents[1]
    sys.path.insert(0,str(root/'cli'))
    import civ2archive
    print(json.dumps(run(args.baseline.resolve(strict=True),root,civ2archive)))
