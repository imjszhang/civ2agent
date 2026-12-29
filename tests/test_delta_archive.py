"""Only synthetic packs, a disposable POSIX archive and a loopback-only HTTP fixture."""
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
import zipfile

from test_execution_archive import append, pack, encode
import civ2archive as archive
import civ2lifecycle as lifecycle


def managed(turn=1):
    files = pack(turn)
    session = json.loads(files["session.json"])
    files["session.json"] = encode(dict(session, record_mode="managed", instance_id="run", game_pid=42))
    files["log.jsonl"] = b'{"ok":true}\n'
    return files


def delta(request, files):
    changes, tails = {}, []
    inventory = archive.manifest(files)
    for name, content in files.items():
        old = request["files"].get(name)
        if old == inventory[name]:
            continue
        if old and name.endswith(".jsonl"):
            tails.append(name)
            content = content[old[0]:]
        changes[name] = content
    changes["__delta__.json"] = encode(dict(v=1, id="sample", base=request["base"],
                                             files=inventory, append=tails))
    return changes


def zipped(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return output.getvalue()


@unittest.skipUnless(os.name == "posix", "POSIX lifecycle reader")
class DeltaArchive(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = archive.SyncCache()
        self.files = managed()
        self.advertise = True
        self.calls = []
        self.edit = lambda d: None
        self.pointer = self.root / "games/sample"

    def fetch(self, gid, url, token, expected=None, *, request=None, capabilities=None):
        self.calls.append(request)
        capabilities["delta"] = self.advertise
        reply = self.files.copy() if request is None else delta(request, self.files)
        self.edit(reply)
        return reply, hashlib.sha256(zipped(reply)).hexdigest()

    def sync(self, phase="record", turn=1, **args):
        payload = dict(phase=phase, id="sample", title="test", record_mode="managed", turn=turn, **args)
        with patch.object(archive, "fetch", self.fetch):
            return lifecycle.sync("http://unused.invalid", "", payload, self.root, "host", cache=self.cache)

    def check_full(self):
        meta, files = archive.read_version(self.root, "sample")
        self.assertEqual(files, self.files)
        self.assertEqual(meta, self.cache._last.meta)
        return meta

    def test_checkpoint_record_late_suffix_and_full_handoff(self):
        self.sync("start_game")
        first = self.pointer.resolve()
        self.files = managed(2)
        self.sync("checkpoint", 2)
        self.assertIn("delta_base", self.check_full())
        append(self.files, 2, "intent", "a", command="move", args={}, action_digest="a"*64)
        self.sync(turn=2, sequence=1)
        append(self.files, 2, "result", "a", command="move", dispatched=True, effect="applied")
        self.files["log.jsonl"] += b'{"changed":1}\n'
        self.sync(turn=2, sequence=2)
        self.assertEqual(self.check_full()["executions"]["seq"], 2)
        self.sync(turn=2, sequence=2)  # unchanged
        self.sync("handoff", 2, sequence=2)
        self.assertNotIn("delta_base", self.check_full())
        self.assertEqual([x is None for x in self.calls], [True, False, False, False, False, True])
        self.assertEqual(self.calls[3]["head"]["seq"], 1)
        self.assertEqual(archive._read_data(first, "sample")[1], managed())

    def test_legacy_then_upgrade_and_process_restart(self):
        self.advertise = False
        self.sync()
        self.advertise = True
        self.sync()
        self.sync()
        self.cache = archive.SyncCache()
        self.sync()
        self.check_full()
        self.assertEqual([x is None for x in self.calls], [True, True, False, True])

    def test_invalid_delta_never_retried_or_published(self):
        self.sync()
        base = self.cache._last
        self.files = managed(2)

        def change(**kw):
            def edit(d):
                d["__delta__.json"] = encode(dict(json.loads(d["__delta__.json"]), **kw))
            return edit

        for bad in (change(id="other"), change(v=True), change(base="0"*64), change(append=[]),
                    change(files={}), lambda d: d.pop("__delta__.json"), lambda d: d.pop("saves/T0002.SAV"),
                    lambda d: d.update({"saves/T0001.SAV": b"new"}),
                    lambda d: d.update({"turns.jsonl": b"short\n"})):
            with self.subTest(edit=bad):
                self.edit = bad
                before = len(self.calls)
                with self.assertRaises(ValueError):
                    self.sync("checkpoint", 2)
                self.assertEqual(len(self.calls), before+1)
                self.assertIs(self.cache._last, base)
                self.assertEqual(self.pointer.resolve(), base.path)

    def test_transport_retry_keeps_original_base_and_rejects_conflicts(self):
        self.sync()
        self.files = managed(2)
        faults = [ConnectionResetError(), HTTPError("unused", 503, "busy", {}, None)]

        def intermittent(reply):
            if faults:
                raise faults.pop(0)

        self.edit = intermittent
        with patch.object(archive.time, "sleep") as sleep:
            self.sync("checkpoint", 2)
            self.assertEqual(sleep.call_count, 2)
        self.assertEqual(len(self.calls), 4)
        self.assertTrue(self.calls[1] and self.calls[1] == self.calls[2] == self.calls[3])
        self.check_full()
        faults.append(HTTPError("unused", 409, "conflict", {}, None))
        with patch.object(archive.time, "sleep") as sleep, self.assertRaises(HTTPError):
            self.sync()
        sleep.assert_not_called()
        self.assertEqual(len(self.calls), 5)

    def test_consistent_checksums_cannot_authorize_rewrites_or_wrong_receipts(self):
        self.sync()
        base = self.cache._last
        for key, content in (
            ("saves/T0001.SAV", b"other"),
            ("snapshots/T0001.json", b"{}"),
            ("session.json", encode(dict(json.loads(self.files["session.json"]), instance_id="other"))),
            ("executions/head.json", encode(dict(seq=1, hash="1"*64))),
            ("log.jsonl", self.files["log.jsonl"] + b"partial"),
        ):
            with self.subTest(key=key):
                self.files = {**managed(), key: content}
                with self.assertRaises(ValueError):
                    self.sync()
                self.assertIs(self.cache._last, base)
                self.assertEqual(self.pointer.resolve(), base.path)
        self.files = managed(2)
        with self.assertRaisesRegex(ValueError, "behind executions"):
            self.sync(sequence=2)
        with patch.object(archive, "_store_version_file", side_effect=OSError("storage failure")):
            with self.assertRaises(OSError):
                self.sync()
        self.assertIs(self.cache._last, base)
        self.assertEqual(self.pointer.resolve(), base.path)
        self.sync()
        self.check_full()

    def test_same_size_and_mtime_and_symlink_do_not_bypass_readback(self):
        self.sync()
        target = self.pointer / "saves/T0001.SAV"
        original = target.stat()
        target.write_bytes(b"save-9")
        os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
        with self.assertRaisesRegex(ValueError, "local archive changed"):
            self.sync()
        other = self.root / "other"
        other.write_bytes(b"save-1")
        target.unlink()
        target.symlink_to(other)
        with self.assertRaisesRegex(ValueError, "local symlink"):
            self.sync()
        self.assertEqual(len(self.calls), 1)

    def test_rotation_only_for_two_unreceipted_autosaves_of_same_owner(self):
        names = ("saves/Pa_自动.SAV", "saves/Pa_自动2.SAV")
        session = dict(json.loads(self.files["session.json"]), prefix="Pa")
        self.files["session.json"] = encode(session)
        for n in (*names, "saves/start.SAV", "saves/root-Pa_自动.SAV", "saves/测_自动.SAV"):
            self.files[n] = b"first"
        self.sync()
        first = self.pointer.resolve()
        for name in names:
            self.files[name] = b"second"
            self.sync()
            self.check_full()
            self.assertEqual((first/name).read_bytes(), b"first")
        for name in ("saves/start.SAV", "saves/root-Pa_自动.SAV", "saves/测_自动.SAV"):
            with self.subTest(name=name):
                self.files[name] = b"third"
                with self.assertRaises(ValueError):
                    self.sync()
                self.files[name] = b"first"
        self.files[names[0]] = b"third"
        for new in (dict(session, prefix="测"), dict(session, save_receipts={"Pa_自动.SAV": {}})):
            self.files["session.json"] = encode(new)
            with self.assertRaises(ValueError):
                self.sync()
        self.files["session.json"] = encode(session)
        self.sync("handoff")
        self.assertNotIn("delta_base", self.check_full())

    def test_full_boundary_cannot_drop_or_replace_delta_history(self):
        self.files["spec.json"] = b"{}"
        self.sync()
        self.sync()
        previous = self.cache._last
        for path in ("spec.json", "log.jsonl", "saves/T0001.SAV", "snapshots/T0001.json"):
            original = self.files.pop(path)
            for dropped in (True, False):
                if not dropped:
                    self.files[path] = b"other\n"
                with self.subTest(path=path, dropped=dropped), self.assertRaises(ValueError):
                    self.sync("handoff")
                self.assertIs(self.cache._last, previous)
                self.assertEqual(self.pointer.resolve(), previous.path)
            self.files[path] = original
        self.sync("handoff")
        self.check_full()

    @unittest.skipUnless(shutil.which("node"), "node required for client stream")
    def test_node_stream_reloads_credential_and_resets_on_failure_and_handoff(self):
        calls, files = [], self.files

        class Server(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                calls.append((self.path, self.headers["authorization"]))
                if self.command == "POST":
                    request = json.loads(self.rfile.read(int(self.headers["content-length"])))
                    data = zipped(delta(request, files))
                else:
                    data = zipped(files)
                digest = "0"*64 if len(calls) == 3 else hashlib.sha256(data).hexdigest()
                self.send_response(200)
                self.send_header("ETag", f'"{digest}"')
                self.send_header("Content-Type", "application/zip")
                self.send_header("X-Civ2-Delta", "1")
                self.end_headers()
                self.wfile.write(data)

            do_POST = do_GET

        with HTTPServer(("127.0.0.1", 0), Server) as server:
            worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
            worker.start()
            try:
                run = subprocess.run(["node", "--input-type=module", "-e", """
                    import {createClient} from './cli/client.mjs';
                    import {writeFile} from 'node:fs/promises';
                    import assert from 'node:assert/strict';
                    const [,root,url] = process.argv, credential = root + '/mock';
                    const client = createClient({root,url,credential,hostId:'host'});
                    const read = (phase,runId='one') => client.sync({phase,runId,id:'sample',title:'test',record_mode:'managed'});
                    await writeFile(credential,'first');
                    await read('start_game');
                    await writeFile(credential,'next');
                    await read('record');
                    await assert.rejects(read('record'), /sync failed: ValueError/);
                    await read('record');
                    await read('handoff');
                    await read('record');
                    await read('record','two');
                """, str(self.root), f"http://127.0.0.1:{server.server_port}"],
                    cwd=Path(__file__).resolve().parents[1], capture_output=True, timeout=15)
                self.assertEqual(run.returncode, 0, run.stderr)
            finally:
                server.shutdown()
                worker.join()
        full = "/pack/sample"
        self.assertEqual([x[0] for x in calls], [full, full+"/delta", full+"/delta", full, full, full, full])
        self.assertEqual([x[1] for x in calls], ["Bearer first"] + ["Bearer next"]*6)
        self.assertEqual(archive.read_version(self.root, "sample")[1], files)


@unittest.skipUnless(os.name == "posix", "POSIX lifecycle reader")
class ObjectVersions(unittest.TestCase):
    """All bytes are synthetic. A database or a preceding manifest must never be needed."""
    fetch = DeltaArchive.fetch
    sync = DeltaArchive.sync
    check_full = DeltaArchive.check_full

    def setUp(self):
        DeltaArchive.setUp(self)
        self.sync("start_game")
        self.action(1)

    def action(self, n):
        append(self.files, 1, "intent", str(n), command="move", args={}, action_digest="b"*64)
        append(self.files, 1, "result", str(n), command="move", dispatched=True, effect="applied")
        self.files['log.jsonl'] += encode(dict(n=n)) + b'\n'
        self.sync(sequence=n*2)
        return self.check_full()

    def store(self):
        return self.pointer.resolve().parent.parent/self.cache._last.meta['storage']['name']

    def test_append_only_suffix_and_independent_versions(self):
        start = self.pointer.resolve()
        old = self.files.copy()
        old_store = self.store()
        contents = old_store.read_bytes()
        meta = self.action(2)
        added = sum(len(b)-len(old[name]) for name,b in self.files.items() if name.endswith('.jsonl'))
        self.assertEqual(old_store, self.store())
        self.assertEqual(old_store.stat().st_size, len(contents)+added)
        self.assertTrue(old_store.read_bytes().startswith(contents))
        self.assertEqual(len(meta['storage']['parts']['executions/T0001.jsonl']),2)
        self.assertEqual(archive._read_data(start,'sample')[1],old)
        self.assertEqual(meta['files'], archive.manifest(self.files))
        (start.parent/'manifest.json').unlink()
        self.check_full()
        self.cache = archive.SyncCache()
        self.sync('handoff',sequence=4)
        self.assertNotIn('storage',self.check_full())
        self.assertEqual((self.pointer/'saves/T0001.SAV').read_bytes(), old['saves/T0001.SAV'])

    def test_old_byte_rewrite_same_size_and_timestamp(self):
        target = self.store()
        stamp = target.stat()
        off,_ = self.cache._last.meta['storage']['parts']['saves/T0001.SAV'][0]
        with target.open('r+b') as f:
            f.seek(off)
            f.write(b'X')
        os.utime(target, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        n = len(self.calls)
        with self.assertRaisesRegex(ValueError,'local archive changed'):
            self.sync()
        self.assertEqual(len(self.calls),n)
        with self.assertRaisesRegex(ValueError,'checksum mismatch'):
            archive.read_version(self.root,'sample')

    def test_crash_after_append_rebases_without_destroying_older_bytes(self):
        old = self.files.copy()
        first = self.pointer.resolve()
        prior = self.store()
        with patch.object(archive.os,'replace',side_effect=OSError('power loss')):
            with self.assertRaises(OSError):
                self.action(2)
        self.assertEqual(self.pointer.resolve(),first)
        self.assertEqual(archive._read_data(first,'sample')[1],old)
        self.sync(sequence=4)
        self.assertNotEqual(self.store(),prior)
        self.check_full()
        self.assertEqual(archive._read_data(first,'sample')[1],old)

    def test_malformed_map_is_never_a_new_baseline(self):
        path = self.pointer.resolve()
        original = self.cache._last.meta
        for bad in [dict(name='../escape'), dict(v=True), dict(end=1<<39),
                    dict(parts={'turns.jsonl':[[0,1],[0,1]]}),dict(parts={})]:
            stored = dict(original['storage'],**bad)
            raw = encode(dict(original,storage=stored))
            (path.parent/'manifest.json').write_bytes(raw)
            (path/archive.archive_store.MARKER).write_bytes(archive.archive_store.marker(raw))
            with self.assertRaises(ValueError):
                archive.read_version(self.root,'sample')
            with self.assertRaisesRegex(ValueError,'archive base changed'):
                self.sync()

    def test_no_follow_object_symlink_or_external_alias(self):
        path = self.store()
        elsewhere = self.root/'private'
        path.rename(elsewhere)
        for make in [path.symlink_to, path.hardlink_to]:
            make(elsewhere)
            with self.assertRaises(ValueError):
                self.sync()
            path.unlink()

    @unittest.skipUnless(os.getenv('CIV2_PLAYER_DIR'), 'requires local player for cross-reader check')
    def test_player_reads_exact_late_registration_prefix(self):
        self.action(2)
        player = Path(os.environ['CIV2_PLAYER_DIR']).resolve()
        js = """
          import {readRows} from './src/decisions.mjs';
          console.log(JSON.stringify(readRows(process.argv[1])));
        """
        def run():
            return subprocess.run(['node','--input-type=module','-e',js,str(self.pointer/'executions')],
                                  cwd=player,capture_output=True,timeout=10)
        result=run()
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout),list(map(json.loads,self.files['executions/T0001.jsonl'].splitlines())))
        off,_ = self.cache._last.meta['storage']['parts']['executions/T0001.jsonl'][1]
        with self.store().open('r+b') as f:
            f.seek(off)
            f.write(b'X')
        self.assertNotEqual(run().returncode,0)
