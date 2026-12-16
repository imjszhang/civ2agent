"""Public executions with no DLL, gateway, model or live network."""
import gzip
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import civ2archive as archive
from civ2lib import record_check
from test_session import recording_board


def encode(data):
    return json.dumps(data, ensure_ascii=False).encode()


def pack(turn=1):
    session = dict(id="sample", title="test", created="a", updated="b", status="active",
                   turn=turn, latest_save=f"T{turn:04}.SAV", turn_records=2, lifecycle=1, record_mode="generic",
                   saved_seq=0, saved_hash="", save_receipts={})
    files = {"turns.jsonl": b"", record_check.EXECUTION_HEAD: encode(dict(seq=0, hash=""))}
    for t in range(1, turn + 1):
        files["turns.jsonl"] += encode({"turn": t}) + b"\n"
        name = f"T{t:04}.SAV"
        data = files["saves/" + name] = f"save-{t}".encode()
        session["save_receipts"][name] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        board = recording_board(t)
        file = f"snapshots/T{t:04}.json"
        if t == 1 or t % 10 == 0:
            files[file] = encode(board)
        else:
            files[file + ".gz"] = gzip.compress(encode(board), mtime=0)
    files["session.json"] = encode(session)
    return files


def append(files, turn, kind, rid, **fields):
    head = json.loads(files.get(record_check.EXECUTION_HEAD, b'{"seq":0,"hash":""}'))
    row = dict(id="sample", instance_id="run", turn=turn, v=2, seq=head["seq"] + 1, kind=kind,
               request_id=rid, at="2026-12-16T01:02:03", source="mcp", prev=head["hash"])
    row.update(fields)
    raw = json.dumps(row, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    row["hash"] = hashlib.sha256(raw).hexdigest()
    path = f"executions/T{turn:04}.jsonl"
    files[path] = files.get(path, b"") + encode(row) + b"\n"
    files[record_check.EXECUTION_HEAD] = encode({"seq": row["seq"], "hash": row["hash"]})


def example():
    files = pack()
    append(files, 1, "intent", "a", command="end-turn", args={})
    append(files, 1, "result", "a", command="end-turn", dispatched=True, effect="unknown")
    append(files, 2, "arrival", "a", from_turn=1)
    return files


class ExecutionIntegrity(unittest.TestCase):
    def test_reject_plan_and_decision_even_with_correct_hashes(self):
        for kind, fields in (("plan", dict(plan_id="p", text="private")),
                             ("intent", dict(command="move", args={}, decision="private")),
                             ("intent", dict(command="move", args={}, v=1))):
            files = pack()
            append(files, 1, kind, "a", **fields)
            with self.assertRaises(ValueError):
                record_check.validate(files, "sample", mode="generic")

    def test_confirmation_and_resolution_references(self):
        files = example()
        append(files, 2, "intent", "b", command="end-turn", args={})
        append(files, 2, "result", "b", command="end-turn", dispatched=False, acknowledgement=True,
               confirms="a", effect="unchanged")
        append(files, 1, "resolution", "a", evidence_request_id="b", effect="unknown")
        self.assertEqual(record_check.validate(files, "sample", mode="generic")["pending"], 0)
        append(files, 2, "intent", "c", command="end-turn", args={})
        append(files, 2, "result", "c", command="end-turn", dispatched=False, acknowledgement=True,
               confirms="b", effect="unchanged")
        with self.assertRaisesRegex(ValueError, "invalid confirmation"):
            record_check.validate(files, "sample", mode="generic")

    def test_cross_turn_late_evidence(self):
        files = example()
        append(files, 2, "intent", "b", command="respond", args={"option": 1}, snapshot=recording_board(2))
        self.assertEqual(record_check.validate(files, "sample", mode="generic")["pending"], 1)
        append(files, 2, "result", "b", command="respond", dispatched=True, effect="applied")
        append(files, 1, "resolution", "a", evidence_request_id="b", effect="applied")
        self.assertEqual([r["seq"] for r in record_check.ordered_rows(files, "sample", mode="generic")], list(range(1, 7)))
        self.assertEqual(record_check.validate(files, "sample", mode="generic")["pending"], 0)

    def test_missing_changed_reordered_and_duplicated(self):
        files = example()
        key = "executions/T0001.jsonl"
        i, r = files[key].splitlines(keepends=True)
        for data in (r, r + i, i + i + r, i + r[:-1], i + r.replace(b"true", b"false")):
            with self.subTest(data=data[:3]), self.assertRaises(ValueError):
                record_check.validate({**files, key: data}, "sample", mode="generic")
        for key in (record_check.EXECUTION_HEAD, "executions/T0002.jsonl"):
            truncated = files.copy()
            del truncated[key]
            with self.assertRaises(ValueError):
                record_check.validate(truncated, "sample", mode="generic")

    def test_reject_bad_references_and_private_keys_even_with_new_hashes(self):
        for extra in (dict(step=3, plan_id="p1"), dict(step=1, plan_id="old"), dict(id="wrong"),
                      dict(snapshot={"turn": 2}), dict(args={"nested": [{"lease": "secret"}]})):
            files = pack()
            append(files, 1, "intent", "a", **dict({"command": "move", "args": {}}, **extra))
            with self.assertRaises(ValueError):
                record_check.validate(files, "sample", mode="generic")
        for kind, rid, payload in (("result", "a", dict(command="end-turn")),
                                   ("resolution", "other", {}), ("arrival", "a", dict(from_turn=1))):
            files = example()
            append(files, 1, kind, rid, **payload)
            with self.assertRaises(ValueError):
                record_check.validate(files, "sample", mode="generic")

    def test_missing_fields_and_wrong_files(self):
        for key in ("units", "tiles", "foreign_cities", "human_turn"):
            files = pack()
            board = json.loads(files["snapshots/T0001.json"])
            del board[key]
            files["snapshots/T0001.json"] = encode(board)
            with self.assertRaisesRegex(ValueError, "incomplete player"):
                archive.inspect(files, "sample", None)
        files = pack()
        files["snapshots/T0001.json.gz"] = gzip.compress(files["snapshots/T0001.json"])
        with self.assertRaisesRegex(ValueError, "duplicate snapshot"):
            archive.inspect(files, "sample", None)

    def test_nested_lease_in_board(self):
        files = pack()
        board = json.loads(files["snapshots/T0001.json"])
        board["notice"] = {"lease": "secret"}
        files["snapshots/T0001.json"] = encode(board)
        with self.assertRaisesRegex(ValueError, "credential"):
            archive.inspect(files, "sample", None)

    def test_managed_history_requires_first_turn_on_first_download(self):
        files = pack(6)
        files["turns.jsonl"] = files["turns.jsonl"].splitlines(keepends=True)[-1]
        with self.assertRaisesRegex(ValueError, "missing turn"):
            archive.inspect(files, "sample", None)
        session = json.loads(files["session.json"])
        del session["turn_records"]
        files["session.json"] = encode(session)
        with self.assertRaisesRegex(ValueError, "unsupported execution"):
            archive.inspect(files, "sample", None)

    def test_managed_logs_and_turn_index_reject_credentials(self):
        for name in ("turns.jsonl", "log.jsonl"):
            files = pack()
            files[name] = encode({"turn": 1, "response": {"lease": {"client": "test"}}}) + b"\n"
            with self.assertRaisesRegex(ValueError, "credential"):
                archive.inspect(files, "sample", None)
            session = json.loads(files["session.json"])
            del session["turn_records"]
            files["session.json"] = encode(session)
            with self.assertRaisesRegex(ValueError, "unsupported execution"):
                archive.inspect(files, "sample", None)


@unittest.skipIf(sys.platform == "win32", "POSIX client")
class ExecutionArchive(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.link = self.root / "games/sample"

    def sync(self, files):
        with patch.object(archive, "fetch", return_value=(files.copy(), "a" * 64)):
            return archive.sync(self.root, "sample", "http://test")

    def test_first_download_after_twelve_turns_then_offline_review(self):
        files = pack(13)
        for t in range(1, 13):
            append(files, t, "intent", f"a{t}", command="end-turn", args={})
            append(files, t, "result", f"a{t}", command="end-turn", dispatched=True, effect="applied")
            append(files, t + 1, "arrival", f"a{t}", from_turn=t)
        self.sync(files)
        with patch("socket.socket", side_effect=AssertionError):
            self.assertEqual(archive.verify(self.root, "sample")["executions"]["seq"], 36)
            summary = archive.review(self.root, "sample")
            self.assertEqual(len(summary["turns"]), 13)
            self.assertNotIn("逐步探索", str(summary))
            self.assertEqual(summary["turns"][-1]["execution_count"], 1)
            detail = archive.review(self.root, "sample", 12)["turns"]
            self.assertEqual(len(detail), 1)
            self.assertEqual(detail[0]["snapshot"]["turn"], 12)
            self.assertEqual(detail[0]["save"], "saves/T0012.SAV")
            self.assertEqual([r["kind"] for r in detail[0]["executions"]], ["arrival", "intent", "result"])
            self.assertEqual(detail[0]["executions"][1]["command"], "end-turn")

    def test_same_turn_append_early_prompt_then_rewrite(self):
        files = pack()
        append(files, 1, "intent", "a", command="end-turn", args={})
        self.sync(files)
        before = self.link.resolve()
        self.sync(example())
        current = self.link.resolve()
        self.assertNotEqual(before, current)
        self.assertEqual((before / "executions/T0001.jsonl").read_bytes(), files["executions/T0001.jsonl"])
        entry = archive.review(self.root, "sample", 2)["turns"][0]
        self.assertIsNone(entry["snapshot"])
        self.assertIsNone(entry["save"])
        altered = pack()
        append(altered, 1, "intent", "a", command="move", args={})
        for candidate in (files, altered, pack()):
            with self.assertRaisesRegex(ValueError, "historical execution conflict"):
                self.sync(candidate)
            self.assertEqual(self.link.resolve(), current)

    def test_refuse_absent_or_mixed_manifest(self):
        meta = self.sync(pack())
        path = self.link.resolve().parent / "manifest.json"
        for changed in (dict(meta, decisions={}), {k: v for k, v in meta.items() if k != "executions"}):
            path.write_bytes(encode(changed))
            with self.assertRaises((ValueError, KeyError)):
                archive.review(self.root, "sample", 1)

    def test_truncated_diagnostic_log_does_not_hide_verified_executions(self):
        files = example()
        files["log.jsonl"] = b'{"command":"state"}\n{"command":'
        self.sync(files)
        report = archive.review(self.root, "sample", 1)
        self.assertEqual(report["commands"], {"state": 1})
        self.assertEqual(report["invalid_commands"], 1)
        self.assertEqual(len(report["turns"][0]["executions"]), 2)
