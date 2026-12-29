"""Prove compact receipts through an installed client, player and optional RSI auditor."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from sync_bench import HERE, check, server
from synthetic_archive import Fixture


def main(app, scripts):
    client = app/'node_modules/civ2agent-client'
    os.environ['CIV2AGENT_DIR'] = str(client)
    sys.path.insert(0,str(client/'cli'))
    import civ2lifecycle as life
    archive = life.archive
    check(Path(archive.__file__).resolve().parent==client/'cli','wrong client')
    if scripts:
        sys.path.insert(0,str(scripts))
        import verify_lifecycle as verifier
        check(verifier.client is archive,'foreign client')
    with TemporaryDirectory() as tmp:
        base=Path(tmp).resolve()
        local=base/'archives'
        f=Fixture(base/'games/sample',100,545)
        cache=archive.SyncCache()
        with server(HERE.parents[1],f.root) as (url,drain):
            def read(phase):
                f.flush()
                payload=f.payload(phase)
                result=life.sync(url,'synthetic-sync',payload,local,'loopback',cache=cache)
                event,=drain()
                check(event['delta_request']==(phase=='record'),'unexpected transport')
                return dict(result,phase=phase,ok=True,sequence=f.seq)
            read('start_game')
            f.act()
            earlier=read('record')
            earlier_files=f.files.copy()
            f.act()
            later=read('record')
            path=cache._last.path
            store=cache._last.meta['storage']
            def player():
                code="""import {readRows} from './src/decisions.mjs';
                  console.log(JSON.stringify(readRows(process.argv[1])));"""
                return subprocess.run(['node','--input-type=module','-e',code,str(path/'executions')],
                                      cwd=app,capture_output=True,timeout=30)
            expected=[r for k,b in f.files.items() if k.startswith('executions/T') for r in map(json.loads,b.splitlines())]
            check(json.loads(player().stdout)==sorted(expected,key=lambda r:r['seq']),'wrong player sequence')
            if scripts:
                def audit(receipt):
                    return verifier.version(local,'sample','Synthetic',receipt,mode='managed',host_id='loopback')[1]
                check(audit(earlier)==earlier_files and audit(later)==f.files,'wrong historical receipts')
            offset,_=store['parts']['executions/T0100.jsonl'][-1]
            with (path.parent.parent/store['name']).open('r+b') as output:
                output.seek(offset)
                output.write(b'X')
            check(player().returncode!=0,'player accepted a changed suffix')
            if scripts:
                check(audit(earlier)==earlier_files,'later damage changed earlier version')
                try:
                    audit(later)
                except ValueError:
                    pass
                else:
                    raise AssertionError('auditor accepted a changed suffix')
            print(json.dumps(dict(rows=len(expected),cross_check=bool(scripts),changed_suffix_rejected=True)))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app',type=Path)
    parser.add_argument('--scripts',type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    main(args.app.resolve(strict=True),args.scripts)
