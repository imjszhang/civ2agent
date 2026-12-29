"""Fast smoke tests for the synthetic benchmark, including both transport modes."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from sync_bench import HERE, compare, run_case, server
from synthetic_archive import Fixture


class BenchmarkChecks(unittest.TestCase):
    def test_same_history_on_disk(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            direct = Fixture(root / "direct", 3, 16)
            stepped = Fixture(root / "stepped", 1, 0)
            for n in range(1, 17):
                stepped.act(advance=n % 8 == 0)
                stepped.flush()
            self.assertEqual(direct.files, stepped.files)
            self.assertEqual(direct.seq, 2 * 16 + 2)
            for path, expected in direct.files.items():
                self.assertEqual((stepped.root / path).read_bytes(), expected)

    def transports(self, replay):
        import sys
        repo = HERE.parents[1]
        sys.path.insert(0, str(repo / "cli"))
        try:
            import civ2lifecycle
        finally:
            sys.path.pop(0)
        for cached in (False, True):
            if replay:
                case = run_case(repo, civ2lifecycle, 1, 0, 8, cached, replay=True)
                self.assertEqual(case["checkpoint"]["n"], 1)
                self.assertEqual(case["record"]["n"], 7)
                yield dict(fixture="test", replay=case)
            else:
                case = run_case(repo, civ2lifecycle, 6, 20, 2, cached)
                self.assertEqual(case["record"]["delta_responses"], 2 if cached else 0)
                self.assertEqual(case["verified_phases"], 5)
                self.assertNotEqual(*[s["digest"] for s in case["hot_samples"]])
                yield dict(fixture="test", cases=[case])

    def test_short_checks_every_archive(self):
        full, cached = self.transports(False)
        compare(full, cached)
        with self.assertRaisesRegex(AssertionError, "different client paths"):
            compare(full, dict(cached, client=True))
        cached["cases"][0]["hot_samples"][0]["digest"] = "changed"
        with self.assertRaisesRegex(AssertionError, "unequal record"):
            compare(full, cached)

    def test_replay_checks_timeline_and_final(self):
        full, cached = self.transports(True)
        compare(full, cached)
        cached["replay"]["steps"][1]["phase"] = "checkpoint"
        with self.assertRaisesRegex(AssertionError, "timelines"):
            compare(full, cached)
        cached["replay"]["final_digest"] = "changed"
        with self.assertRaisesRegex(AssertionError, "unequal replay"):
            compare(full, cached)

    def test_node_client_uses_same_archive_protocol(self):
        import sys
        repo = HERE.parents[1]
        sys.path.insert(0, str(repo / "cli"))
        try:
            import civ2lifecycle
        finally:
            sys.path.pop(0)
        js = run_case(repo, civ2lifecycle, 1, 0, 8, True, replay=True, client=True)
        self.assertEqual(js["record"]["delta_responses"], 7)
        self.assertEqual(js["checkpoint"]["delta_responses"], 1)
        self.assertFalse(js["final"]["delta_response"])

    def test_native_autosaves_rotate_and_old_versions_remain_independent(self):
        import sys
        repo = HERE.parents[1]
        sys.path.insert(0, str(repo / "cli"))
        try:
            import civ2lifecycle as life
        finally:
            sys.path.pop(0)
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            game, local = root / "sample", root / "local"
            f = Fixture(game, 1, 0)
            f.game["prefix"] = "Pa"
            cache = life.archive.SyncCache()
            with server(repo, game) as (url, drain):
                for n in range(5):
                    if n:
                        f.act(advance=True)
                    for i, suffix in enumerate(("自动", "自动2")):
                        f.put(f"saves/Pa_{suffix}.SAV", f"synthetic {n-i}".encode())
                    f.flush()
                    life.sync(url, "synthetic-sync", f.payload("checkpoint" if n else "start_game"),
                              local, "loopback", cache=cache)
                    self.assertEqual([r["delta_response"] for r in drain()], [bool(n)])
                    self.assertEqual(life.archive.read_version(local, "sample")[1], f.files)
                    if not n:
                        first = (local / "games/sample").resolve()
                self.assertEqual((first / "saves/Pa_自动.SAV").read_bytes(), b"synthetic 0")


if __name__ == "__main__":
    unittest.main()
