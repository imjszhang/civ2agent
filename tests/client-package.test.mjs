import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient, stateDigest } from 'civ2agent-client';

test('player digest preserves relationships across reference changes', () => {
  const board = {
    player_view:1, game_pid:17, lease:'stub', desktop_paused:false, background:true,
    cities:[{id:11,index:11,name:'北京'}], units:[{id:12,index:12,home:11}],
    active_unit:12, move_unit:3, notice:null,
  };
  // Same hash as the private zero-based slot equivalent in test_lifecycle_client.py.
  const expected = '1c9dca4b72c78dc8463c0b80123c6b2c244a916e0fdcc8890ab56da3126c874c';
  assert.equal(stateDigest(board), expected);
  assert.equal(stateDigest({...board,game_pid:18,lease:'new',background:false}), expected);
  assert.notEqual(stateDigest({...board,move_unit:2}), expected);
  const command = {shortcut:'r',caption:'铺设道路(R)',enabled:true,action:'road'};
  const observed = {...board,human_turn:true,turn_controls:{wait_at_turn_end:true,commands:[command]}};
  assert.equal(stateDigest(observed),'7cf8d02574e6bc14ff75cfc8682109ff5d3c1b6afe19f5151a631b727564cbe9');
  assert.notEqual(stateDigest({...observed,turn_controls:{...observed.turn_controls,wait_at_turn_end:false}}),
    stateDigest(observed));
  assert.throws(()=>stateDigest({...observed,turn_controls:{...observed.turn_controls,commands:[
    {...command,caption:'建筑铁路(R)'}]}}),/invalid turn controls/);
  assert.notEqual(stateDigest({...board,notice:{text:'new'}}), expected);
  assert.throws(() => stateDigest({...board,active_unit:11}), /missing player reference/);
  assert.throws(() => stateDigest({...board,units:[{id:11,index:11,home:11}]}), /invalid player reference/);
  assert.throws(() => stateDigest({...board,player_view:2}), /unknown player view/);
});

test('the supervisor expects a bare origin and absolute paths', () => {
  const config = {url:'http://localhost:4733',root:tmpdir(),hostId:'pc',credential:join(tmpdir(),'stub')};
  for (const url of ['file:///tmp/a','http://token@localhost','http://localhost?secret=1',
    'https://localhost/#password','https://localhost/mcp']) {
    assert.throws(() => createClient({...config,url}), /invalid gateway origin/);
  }
  assert.throws(() => createClient({...config,root:'.'}), /absolute/);
  assert.throws(() => createClient({...config,credential:'relative'}), /absolute/);
});

test('offline tarball installs with just the trusted client, both handbooks and Python helpers',
  {skip:process.platform==='win32'}, t => {
    const repo = fileURLToPath(new URL('../', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(),'civ2 client-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const [pack] = JSON.parse(execFileSync('npm',
      ['pack','--json','--offline','--ignore-scripts','--pack-destination',dir],
      {cwd:repo,encoding:'utf8'}));
    assert.equal(pack.name, 'civ2agent-client');
    const read = path => readFileSync(join(repo, path), 'utf8');
    const {version} = JSON.parse(read('package.json'));
    assert.equal(pack.version, version);
    assert.equal(pack.filename, 'civ2agent-client-'+version+'.tgz');
    for (const file of ['README.md','README.zh-CN.md']) {
      assert.ok(read(file).includes(pack.filename), file+' must reference the current client');
    }
    assert.deepEqual(pack.files.map(f=>f.path).filter(f=>!/^README[.]/.test(f)).sort(), [
      'package.json','cli/client.mjs','cli/player-transport.mjs','cli/lifecycle.mjs','cli/lifecycle-evidence.mjs','cli/window-follow.mjs',
      'cli/switch-receipts.mjs',
      'cli/civ2archive.py','cli/civ2lifecycle.py','cli/civ2lib/__init__.py','cli/civ2lib/archive_store.py',
      'cli/reports.mjs','cli/turn-controls.mjs','cli/civ2lib/turn_commands.json','cli/civ2lib/reports.py','cli/civ2lib/board.py','cli/civ2lib/record_check.py','cli/civ2lib/operations.py','cli/civ2lib/action_paths.json','cli/civ2lib/modal.py','cli/civ2lib/terminal.py',
      'skills/civ2agent/SKILL.md','skills/civ2agent/references/play.md',
    ].sort());
    writeFileSync(join(dir,'package.json'), '{"private":true}');
    execFileSync('npm', ['install','--offline','--no-fund','--no-audit','--ignore-scripts',
      '--no-package-lock',join(dir,pack.filename)], {cwd:dir});
    for (const {path} of pack.files) {
      assert.deepEqual(readFileSync(join(dir,'node_modules',pack.name,path)), readFileSync(join(repo,path)), path);
    }
    writeFileSync(join(dir,'probe.mjs'), `
      import assert from 'node:assert/strict';
      import {runTask,inspectTask,stateDigest,skillText,createClient,openPlayer,inspectReceipt,verifySwitches} from 'civ2agent-client';
      for (const fn of [runTask,inspectTask,stateDigest,openPlayer,inspectReceipt,verifySwitches]) assert.equal(typeof fn,'function');
      const text = await skillText();
      assert.match(text,/name: civ2agent/);
      assert.match(text,/## 回合记录/);
      const root = process.cwd();
      const client = createClient({url:'http://127.0.0.1:1',credential:root+'/absent',root,hostId:'pc'});
      // A controlled Python validation failure proves the script loaded without an external checkout.
      await assert.rejects(client.verifyLocal({id:'../escape'}), /verify-local failed: ValueError/);
      await assert.rejects(client.preflight(), /preflight failed: ValueError/);
    `);
    execFileSync(process.execPath, ['probe.mjs'], {cwd:dir});
  });
