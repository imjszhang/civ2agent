import hashlib
import io
import json
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import civ2archive as archive


from test_session import recording_board, native


def proof(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def fixture(turn=1):
    game = dict(id="example", title="test", created="a", updated="b", status="active",
                turn=turn, latest_save=f"T{turn:04}.SAV", lifecycle=1, turn_records=2,
                record_mode="generic", saved_seq=0, saved_hash="", save_receipts={})
    files = {"executions/head.json": b'{"seq":0,"hash":""}', "turns.jsonl": b""}
    for i in range(1, turn + 1):
        files["turns.jsonl"] += json.dumps({"turn": i}).encode() + b"\n"
        files[f"snapshots/T{i:04}.json"] = json.dumps(recording_board(i)).encode()
        tag = f"T{i:04}.SAV"
        files["saves/" + tag] = native(i)
        game["save_receipts"][tag] = proof(native(i))
    files["session.json"] = json.dumps(game).encode()
    return files


@unittest.skipUnless(sys.platform != "win32", "POSIX client")
class ArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.path = self.root / "games/example"
        self.sync(fixture())
        self.before = self.path.resolve()

    def sync(self, files):
        with patch.object(archive, "fetch", return_value=(files.copy(), "a" * 64)):
            return archive.sync(self.root, "example", "http://test")

    def test_repeated_and_offline(self):
        self.sync(fixture())
        self.assertEqual(self.before, self.path.resolve())
        with patch("socket.socket", side_effect=AssertionError):
            meta, files = archive.read_version(self.root, "example")
            self.assertEqual(archive.inspect(files, "example", "test")["turn"], 1)
            self.assertEqual(meta["files"], archive.manifest(fixture()))

    def test_pause_save_is_verified_separately_from_turn_start(self):
        files = fixture()
        data = files["saves/P0001.SAV"] = b"latest progress"
        session = json.loads(files["session.json"])
        session["latest_save"] = "P0001.SAV"
        session["save_receipts"]["P0001.SAV"] = proof(data)
        files["session.json"] = json.dumps(session).encode()
        self.sync(files)
        self.assertEqual(archive.review(self.root, "example")["latest_save"], "saves/P0001.SAV")
        self.assertEqual((self.path / "saves/T0001.SAV").read_bytes(), native(1))
        files["saves/P0001.SAV"] = b"partial"
        with self.assertRaisesRegex(ValueError, "unverified latest save"):
            archive.inspect(files, "example", "test")

    def test_remote_pruning(self):
        files = fixture(2)
        del files["saves/T0001.SAV"]
        meta = self.sync(files)
        self.assertEqual(meta["retained"], ["saves/T0001.SAV"])
        self.assertEqual(archive.read_version(self.root, "example")[1], fixture(2))

    def test_missing_and_recovery(self):
        files = fixture(3)
        del files["saves/T0002.SAV"]
        with self.assertRaises(ValueError):
            self.sync(files)
        self.assertEqual(self.before, self.path.resolve())
        self.assertEqual(self.sync(fixture(3))["turn"], 3)

    def test_interrupted_or_changing(self):
        for error in (TimeoutError(), ValueError("source changed"), zipfile.BadZipFile()):
            with patch.object(
                archive, "fetch", side_effect=[error, (fixture(2), "b" * 64)]
            ) as fetch, patch("time.sleep"):

                def attempt():
                    self.assertEqual(self.path.resolve(), self.before)
                    return archive.sync(self.root, "example", "http://test")

                self.assertEqual(archive.retry(attempt)["turn"], 2)
                self.assertEqual(fetch.call_count, 2)
            self.before = self.path.resolve()

    def test_twelve_turns(self):
        self.sync(fixture(2))
        files = fixture(12)
        for i in (1, 2):
            del files[f"saves/T{i:04}.SAV"]
        self.assertEqual(len(self.sync(files)["retained"]), 2)
        with patch("socket.socket", side_effect=AssertionError):
            self.assertEqual(len(archive.review(self.root, "example")["turns"]), 12)
            self.assertEqual(archive.read_version(self.root, "example")[1], fixture(12))

    def test_other_source(self):
        with patch.object(archive, "fetch", return_value=(fixture(2), "c" * 64)):
            with self.assertRaises(ValueError):
                archive.sync(self.root, "example", "http://other")
        self.assertEqual(self.before, self.path.resolve())

    def test_limits(self):
        with patch.object(archive, "LIMIT", 3), self.assertRaises(ValueError):
            archive.unpack(b"1234")

    def test_disk_failure(self):
        with patch.object(archive.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.sync(fixture(2))
        self.assertEqual(self.path.resolve(), self.before)
        self.assertEqual(archive.read_version(self.root, "example")[1], fixture())

    def test_collision(self):
        for field in ["title", "created", "id"]:
            files = fixture(2)
            s = json.loads(files["session.json"])
            s[field] = "other"
            files["session.json"] = json.dumps(s).encode()
            with self.assertRaises(ValueError):
                self.sync(files)
            self.assertEqual(self.path.resolve(), self.before)

    def test_tamper(self):
        (self.path / "saves/T0001.SAV").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.sync(fixture(2))

    def test_invalid_zip(self):
        for names in (
            ["../a"],
            ["agent/../../a"],
            ["agent/A", "agent/a"],
            ["/abs"],
            ["backup/a"],
            ["agent/link"],
            ["agent/..\\bad"],
        ):
            raw = io.BytesIO()
            with zipfile.ZipFile(raw, "w") as z:
                for n in names:
                    info = zipfile.ZipInfo(n)
                    if n == "agent/link":
                        info.external_attr = stat.S_IFLNK << 16
                    z.writestr(info, b"test")
            with self.assertRaises(ValueError):
                archive.unpack(raw.getvalue())
        with self.assertRaises(zipfile.BadZipFile):
            archive.unpack(b"broken")

    def test_download_verifies_actual_bytes(self):
        import hashlib
        from email.message import Message

        raw = io.BytesIO()
        with zipfile.ZipFile(raw, "w") as z:
            for n, data in fixture(2).items():
                z.writestr(n, data)
        body = raw.getvalue()
        digest = hashlib.sha256(body).hexdigest()
        with patch.object(archive, "build_opener") as factory:
            request = factory.return_value.open
            response = request.return_value.__enter__.return_value
            response.status = 200
            response.headers = Message()
            response.headers["Content-Type"] = "application/zip"
            response.headers["ETag"] = '"' + digest + '"'
            response.read.return_value = body[:-1]
            with self.assertRaisesRegex(ValueError, "checksum"):
                archive.sync(self.root, "example", "http://test")
            self.assertEqual(self.before, self.path.resolve())
            response.read.return_value = body
            with self.assertRaisesRegex(ValueError, "checksum"):
                archive.sync(self.root, "example", "http://test", expected="0" * 64)
            self.assertEqual(self.before, self.path.resolve())
            request.reset_mock()
            meta = archive.sync(self.root, "example", "http://test", expected=digest)
            self.assertEqual(meta["sha256"], digest)
            self.assertEqual(request.call_count, 1)
            self.assertEqual(request.call_args.args[0].get_header("If-match"), '"' + digest + '"')

    def test_midgame_start_requires_verified_native_import(self):
        files = fixture(2)
        files["turns.jsonl"] = files["turns.jsonl"].splitlines()[1]
        del files["saves/T0001.SAV"], files["snapshots/T0001.json"]
        with self.assertRaisesRegex(ValueError, "missing turn"):
            archive.inspect(files, "example", None)
        s = json.loads(files["session.json"])
        s["imported"] = True
        del s["save_receipts"]["T0001.SAV"]
        files["saves/import.SAV"] = native(2)
        s["save_receipts"]["import.SAV"] = proof(native(2))
        files["session.json"] = json.dumps(s).encode()
        self.assertEqual(archive.inspect(files, "example", None)["turn"], 2)
        files["saves/import.SAV"] = native(1)
        with self.assertRaises(ValueError):
            archive.inspect(files, "example", None)

    def test_history_cannot_shrink(self):
        files = fixture(2)
        files["turns.jsonl"] = files["turns.jsonl"].splitlines()[1]
        with self.assertRaisesRegex(ValueError, "historical turn conflict"):
            self.sync(files)
        self.assertEqual(self.path.resolve(), self.before)

    def test_symlinked_archive_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            alias = Path(tmp) / "alias"
            alias.symlink_to(self.root)
            self.assertEqual(archive.verify(alias, "example")["turn"], 1)


class IndependentVersions(unittest.TestCase):
    def test_clone_or_copy_is_independent_and_verified(self):
        with tempfile.TemporaryDirectory() as tmp:
            first, second = Path(tmp)/"first", Path(tmp)/"second"
            data = b"x"*70000
            archive._store_version_file(first, data)
            archive._store_version_file(second, data, first)
            self.assertFalse(first.samefile(second))
            second.write_bytes(b"changed")
            self.assertEqual(first.read_bytes(), data)
            with self.assertRaises(FileExistsError):
                archive._store_version_file(second, data, first)
            self.assertEqual(second.read_bytes(), b"changed")
