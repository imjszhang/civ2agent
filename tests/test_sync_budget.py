"""Deadline and retry accounting with synthetic archives and a monotonic fake clock."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
from types import SimpleNamespace
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import URLError

from test_delta_archive import managed, delta
import civ2archive as archive
import civ2lifecycle as api


@unittest.skipUnless(os.name == "posix", "POSIX lifecycle reader")
class SyncBudget(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.args = SimpleNamespace(url="http://unused.invalid", timed_sync=True, root=self.root,
                                    credential=self.root/"mock", host_id="host")
        self.args.credential.write_text("fake-secret", encoding="utf-8")
        self.request = dict(sentAt=100000, budgetMs=125000,
                            payload=dict(phase="record", id="sample", title="test", record_mode="managed"))
        self.now = 50
        self.frames = StringIO()
        for key, func in (("time_ns", lambda: 100000*1000000), ("monotonic", lambda: self.now),
                          ("sleep", self.advance)):
            clock = patch.object(archive.time, key, func)
            clock.start()
            self.addCleanup(clock.stop)

    def advance(self, seconds):
        self.now += seconds

    def read(self, work, cache=None):
        with redirect_stdout(self.frames), patch.object(archive, "fetch", side_effect=work) as fetch:
            self.fetch = fetch
            return api._sync_request(self.args, self.request, cache)

    def rows(self):
        raw = self.frames.getvalue()
        self.assertNotIn("fake-secret", raw)
        self.assertNotIn(str(self.root), raw)
        return list(map(json.loads, raw.splitlines()))

    def test_three_distinct_waits_then_one_expired_close_never_replayed(self):
        files = managed()
        waits = iter([25.386, 36.010, 50.009, 126.093])
        cache = archive.SyncCache()
        def read(*a, request=None, capabilities=None, **kw):
            self.advance(next(waits))
            capabilities["delta"] = True
            return (delta(request, files) if request else files.copy()), "a"*64
        for _ in range(3):
            self.assertEqual(self.read(read, cache)["turn"], 1)
            self.assertEqual(self.fetch.call_count, 1)
        old = (self.root/"games/sample").resolve()
        self.request["payload"]["phase"] = "close_game"
        with self.assertRaises(archive.ArchiveTimeout) as exc:
            self.read(read, cache)
        self.assertEqual(exc.exception.stage, "fetch")
        self.assertEqual(self.fetch.call_count, 1)
        self.assertIsNone(self.fetch.call_args.kwargs.get("request"))
        self.assertEqual((self.root/"games/sample").resolve(), old)
        rows = self.rows()
        self.assertEqual([r[1] for r in rows if r[0] == "fetch" and r[1] >= 0],
                         [25386, 36010, 50009, 126093])
        self.assertEqual(rows[-1], ["failed", "ArchiveTimeout", "fetch"])

    def test_startup_and_retry_share_budget_even_for_a_cold_read(self):
        self.request.update(sentAt=98000, budgetMs=3000)
        with self.assertRaises(archive.ArchiveTimeout) as exc:
            self.read(URLError("fake-secret"))
        self.assertEqual(exc.exception.stage, "retry_wait")
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(self.now, 50)
        self.assertEqual(self.rows()[-1], ["failed", "ArchiveTimeout", "retry_wait"])
        self.request.update(sentAt=90000)
        with self.assertRaises(archive.ArchiveTimeout) as exc:
            self.read(TimeoutError())
        self.assertEqual(exc.exception.stage, "startup")
        self.fetch.assert_not_called()

    def test_retries_are_counted_but_a_proof_failure_is_not_retried(self):
        data = managed()
        receipt = self.read([URLError("offline"), TimeoutError(), (data, "e"*64)])
        self.assertEqual(receipt["turn"], 1)
        rows = self.rows()
        self.assertEqual(rows.count(["fetch", -1]), 3)
        self.assertEqual([r[1] for r in rows if r[0]=="retry_wait" and r[1]>=0], [1000, 2000])
        self.assertNotIn("steps", receipt)
        with self.assertRaisesRegex(ValueError, "fake-secret"):
            self.read(ValueError("fake-secret"))
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(self.rows()[-1][:2], ["failed", "ValueError"])

    def test_checkpoint_always_cold_reads_and_never_republishes_failed_readback(self):
        files = managed()
        cache = archive.SyncCache()
        def read(*a, request=None, capabilities=None, **kw):
            capabilities["delta"] = True
            return (delta(request, files) if request else files.copy()), "a"*64
        self.read(read, cache)
        self.request["payload"]["phase"] = "checkpoint"
        real = archive.read_version
        calls = []
        def corrupted(*args, **kwargs):
            calls.append(kwargs.get("_verified"))
            if len(calls)==2:
                raise TimeoutError("fake-secret")
            return real(*args, **kwargs)
        with patch.object(archive, "read_version", corrupted), self.assertRaises(TimeoutError):
            self.read(read, cache)
        self.assertIsNotNone(calls[0])
        self.assertIsNone(calls[1])
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(self.rows()[-2][0], "readback")

    def test_legacy_input_still_returns_plain_receipt(self):
        self.args.timed_sync = False
        self.request = self.request["payload"]
        self.assertEqual(self.read([(managed(), "e"*64)])["turn"], 1)
        self.assertEqual(self.rows(), [])
