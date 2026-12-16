"""Trusted local lifecycle client. No real credentials, server or native game."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_decision_archive import pack, plan, encode, example
import civ2lifecycle as client
from civ2archive import inspect


def paused():
    files = pack()
    plan(files, 1)
    s = json.loads(files["session.json"])
    name = "pauses/" + 32 * "b" + ".json.gz"
    raw = files[name] = gzip.compress(files["snapshots/T0001.json"])
    for save in ("P0001.SAV", "P0001-12345678.SAV"):
        data = files["saves/" + save] = save.encode()
        s["save_receipts"][save] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    s.update(lifecycle=1, status="paused", latest_save=save, instance_id="run",
             pause=dict(snapshot=name, turn=1, instance_id="run", save=save,
                        sha256=hashlib.sha256(raw).hexdigest(), **json.loads(files["agent/decisions/head.json"])))
    files["session.json"] = encode(s)
    files["agent/strategy/T0001.md"] = b"a\r\nb"
    files["agent/notes.md"] = b"handoff-1"
    return files


class TestLifecycleClient(unittest.TestCase):
    def test_latest_pause_and_anchor(self):
        files = paused()
        self.assertEqual(inspect(files, "sample", "test")["latest_save"], "P0001-12345678.SAV")
        for edit in [dict(hash="c"*64), dict(seq=0, hash=""), dict(save="P0001.SAV"),
                     dict(turn=2), dict(instance_id="old"), dict(snapshot="snapshots/T0001.json")]:
            session = json.loads(files["session.json"])
            session["pause"].update(edit)
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                inspect({**files, "session.json": encode(session)}, "sample", "test")
        for key in ["saves/P0001.SAV", "pauses/" + 32*"b" + ".json.gz"]:
            with self.subTest(key=key), self.assertRaises((ValueError, OSError)):
                inspect({**files, key: b"broken"}, "sample", "test")

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_result_row_does_not_settle_an_unknown_dispatch(self):
        args = dict(id="sample", title="test", turn=1, sequence=4, phase="preflight")
        files = example()
        self.assertEqual(client.archive.record_check.validate(files, "sample")["pending"], 0)
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "outcome pending"):
                client.sync("url", "token", args, Path(temp), "test")
            self.assertFalse((Path(temp) / "games/sample").exists())

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_receipt_and_rewrite(self):
        files = paused()
        args = dict(id="sample", title="test", turn=1, sequence=1, planTurn=1, marker="handoff-1")
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            root = Path(temp)
            receipt = client.sync("url", "token", args, root, "test")
            self.assertTrue(receipt["notes_verified"])
            self.assertEqual(receipt["strategy_sha256"], hashlib.sha256(b"a\nb").hexdigest())
            self.assertEqual(receipt["version"], (root / "games/sample").resolve().parent.name)
            s = json.loads(files["session.json"])
            name = s["pause"]["snapshot"]
            files[name] = gzip.compress(files["snapshots/T0001.json"] + b" ")
            s["pause"]["sha256"] = hashlib.sha256(files[name]).hexdigest()
            files["session.json"] = encode(s)
            with self.assertRaisesRegex(ValueError, "historical snapshot"):
                client.sync("url", "token", args, root, "test")
            self.assertEqual(receipt["pause"], json.loads((root / "games/sample/session.json").read_bytes())["pause"])

    def test_no_retry_on_control_failure(self):
        with patch.object(client, "build_opener") as transport:
            http = transport.return_value
            http.open.side_effect = TimeoutError()
            with self.assertRaises(TimeoutError):
                client.control("http://pc", "admin", {"op": "grant"})
            self.assertEqual(http.open.call_count, 1)
