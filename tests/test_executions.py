"""V2 end-to-end Python boundary with a simulated Civ2 installation and game pipe."""
import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import test_session as fixture
import civ2archive as archive
import civ2library
from civ2lib import pipe, receipts, record_check, saves, store, turn_records


class ExecutionHistory(unittest.TestCase):
    def setUp(self):
        self.host = fixture.MatchIdentity()
        self.host.setUp()
        self.addCleanup(self.host.tearDown)
        store.lock_path().unlink()
        self.board = fixture.recording_board(1)
        self.path = None

    def start(self, mode="managed"):
        playing = dict(ok=True, game_pid=4242, in_game=True)
        replies = [dict(ok=False, error="not_connected"), dict(playing, in_game=False), playing]
        with self.host.game(playing, self.board), patch.object(fixture.session, "transact", side_effect=replies), \
                patch.object(fixture.session, "game_running", return_value=False), \
                patch.object(fixture.session, "ensure_menu"), patch.object(fixture.session, "drive_setup"), \
                patch.object(fixture.session, "autosave_prefix", return_value="JS"), \
                patch.object(fixture.session, "after_start", return_value=None), \
                patch.object(saves, "load_game", side_effect=lambda p: dict(ok=True, file=str(p))):
            code, reply = fixture.run(["new", "--spec", "{}", "--record-mode", mode])
        self.assertEqual(code, 0, reply)
        self.path = Path(reply["dir"]).resolve()
        self.assertEqual(reply["checkpoint"]["saved"], "T0001.SAV")
        s = store.load(self.path)
        self.assertEqual((s["turn_records"], s["record_mode"], s["lifecycle"]), (2, mode, 1))
        self.assertFalse({"request", "guide", "rule"}.intersection(s))
        return s

    def files(self):
        return {p.relative_to(self.path).as_posix(): p.read_bytes() for p in self.path.rglob("*")
                if p.is_file() and "backup" not in p.parts}

    def act(self, rid, source="mcp", digest="a"*64, dispatch=None, name="move", private=None):
        with patch.dict(os.environ, CIV2_REQUEST_ID=rid, CIV2_ACTION_SOURCE=source, CIV2_ACTION_DIGEST=digest,
                        **({"CIV2_DECISION": json.dumps(private)} if private else {})):
            return turn_records.act(name, {"unit": 2, "x": 5, "y": 3},
                                    dispatch or (lambda: receipts.receipt(name, {"ok": True}, self.board,
                                                                         self.board, "unchanged", True)),
                                    lambda payload, connect_s: dict(self.board))

    def pause(self):
        with self.host.game(dict(ok=True, in_game=True), self.board), \
                patch.object(fixture.session, "game_running", side_effect=[True] + [False]*12), \
                patch.object(fixture.session, "quit_game", return_value={"ok": True}):
            code, reply = fixture.run(["close", "--expected-id", self.path.name, "--expected-instance",
                                       store.load(self.path)["instance_id"]])
        self.assertEqual(code, 0, reply)
        self.assertTrue(all(reply[k] for k in ("saved", "pause_verified", "exited", "restored", "unlocked")))
        return reply

    def test_new_pause_and_reload_without_any_private_tools(self):
        s = self.start()
        self.assertEqual(archive.inspect(self.files(), s["id"], None)["saved_seq"], 0)
        with self.host.game(dict(ok=True, in_game=True), self.board):
            self.assertEqual(fixture.run(["status", str(self.path)])[0], 0)
        for op in ("get_context", "write_strategy", "write_notes"):
            with self.assertRaises(ValueError):
                civ2library.execute(op, dict(id=s["id"], text="do-not-copy"))
        for args in [["resume", str(self.path), "--guide", "private"], ["rule", str(self.path), "--use", "none"],
                     ["record-run", str(self.path), '{"name":"do-not-copy"}']]:
            self.assertNotEqual(fixture.run(args)[0], 0)
        send = Mock()
        self.assertFalse(self.act("A", digest="", dispatch=send)["dispatched"])
        self.assertFalse(self.act("A", private=dict(decision="do-not-copy"), dispatch=send)["dispatched"])
        self.assertEqual(self.act("A")["record_seq"], 2)
        self.assertFalse(self.act("A", dispatch=send)["dispatched"])
        send.assert_not_called()
        for i, source in enumerate(["page", "cli"]):
            self.assertEqual(self.act(f"local-{i}", source)["record_seq"], 4 + i*2)
        pause = self.pause()
        self.assertEqual((pause["latest_save"], pause["record_seq"]), ("P0001.SAV", 6))
        files = self.files()
        self.assertFalse((self.path / "agent").exists())
        self.assertNotIn("brief.md", files)
        self.assertNotIn(b"do-not-copy", b"".join(files.values()))
        saved, meta = archive._inspect(files, s["id"], None)
        self.assertEqual((meta["format"], saved["saved_hash"]), ("v2", meta["hash"]))
        rows = record_check.ordered_rows(files, s["id"], v=2, mode="managed")
        self.assertEqual(rows[0]["action_digest"], "a"*64)
        self.assertEqual(rows[0]["args"], dict(unit=2, x=5, y=3))
        self.assertEqual([r["source"] for r in rows[::2]], ["mcp", "page", "cli"])
        self.assertNotIn("action_digest", rows[2])
        with self.host.game({"ok": True, "in_game": False}, self.board), \
                patch.object(fixture.session, "ensure_menu"), \
                patch.object(fixture.session, "load_game", side_effect=lambda p: dict(ok=True, file=str(p))):
            code, reply = fixture.run(["resume", str(self.path)])
        self.assertEqual(code, 0, reply)
        self.assertTrue(reply["pause_verified"])
        self.assertEqual(reply["record_seq"], 6)
        self.assertNotEqual(reply["instance_id"], s["instance_id"])
        self.assertFalse((self.path / "agent").exists())

    def native_import(self):
        name = "native266"
        self.path = self.host.folder.resolve().parent / name
        self.board = fixture.recording_board(266)
        civ2library.execute("import_save", dict(id=name, record_mode="generic",
                                              data=base64.b64encode(fixture.native(266)).decode()))
        self.assertFalse((self.path / "agent").exists())

    def load_import(self):
        hello = dict(ok=True, in_game=False)

        def load(file):
            hello["in_game"] = True
            return dict(ok=True, file=str(file))

        with self.host.game(hello, self.board), patch.object(fixture.session, "ensure_menu"), \
                patch.object(fixture.session, "autosave_prefix", return_value="JS"), \
                patch.object(fixture.session, "load_game", side_effect=load):
            return fixture.run(["resume", str(self.path)])

    def test_native_import_then_pause_resume_and_archive(self):
        self.native_import()
        code, reply = self.load_import()
        self.assertEqual(code, 0, reply)
        self.assertEqual(reply["checkpoint"]["latest_save"], "T0266.SAV")
        self.assertEqual(reply["record_seq"], 0)
        original = reply["instance_id"]
        self.assertEqual(self.act("m1", digest="")["record_seq"], 2)
        paused = self.pause()
        self.assertEqual(paused["latest_save"], "P0266.SAV")
        files = self.files()
        self.assertEqual(files["saves/import.SAV"], fixture.native(266))
        saved = archive.inspect(files, self.path.name, None)
        self.assertTrue(saved["imported"])
        self.assertEqual(saved["record_mode"], "generic")
        self.assertEqual(saved["identity"]["leader"], self.board["civ"]["leader"])
        code, reply = self.load_import()
        self.assertEqual(code, 0, reply)
        self.assertTrue(reply["pause_verified"])
        self.assertEqual(reply["record_seq"], 2)
        self.assertNotEqual(reply["instance_id"], original)
        self.assertEqual(self.pause()["latest_save"], "P0266.SAV")

    def test_native_import_never_falls_back_after_tampering(self):
        self.native_import()
        (self.path / "saves/import.SAV").write_bytes(fixture.native(265))
        code, reply = self.load_import()
        self.assertNotEqual(code, 0)
        self.assertEqual(reply["error"], "game_fault")
        self.assertFalse(store.lock_path().exists())
        self.assertFalse((self.path / "backup").exists())

    def test_native_import_rejects_loaded_turn_mismatch(self):
        self.native_import()
        self.board = fixture.recording_board(267)
        code, reply = self.load_import()
        self.assertNotEqual(code, 0)
        self.assertEqual(reply["error"], "wrong_game")
        self.assertNotIn("checkpoint", reply)
        self.assertFalse((self.path / "turns.jsonl").exists())

    def test_generic_action_advances_without_registration_or_plan(self):
        s = self.start("generic")
        def advance():
            before = self.board
            self.board = fixture.recording_board(2)
            return receipts.receipt("end-turn", {"ok": True}, before, self.board, "applied", True)
        with self.host.game(dict(ok=True, in_game=True), fixture.recording_board(2)):
            out = self.act("r1", digest="", dispatch=advance, name="end-turn")
        self.assertEqual(out["checkpoint"]["saved"], "T0002.SAV")
        self.assertEqual(self.pause()["latest_save"], "T0002.SAV")
        files = self.files()
        archive.inspect(files, s["id"], None)
        rows = record_check.ordered_rows(files, s["id"], v=2, mode="generic")
        self.assertEqual([r["kind"] for r in rows], ["intent", "result", "arrival"])
        self.assertNotIn("action_digest", rows[0])

    def test_reject_mixed_downgraded_and_tampered_executions(self):
        s = self.start()
        self.act("A")
        self.pause()
        files = self.files()
        def rejected(edited):
            with self.assertRaises(ValueError):
                archive.inspect(edited, s["id"], None)
        for file in ("agent/notes.md", "brief.md", "agent/decisions/head.json", "runs/note.txt"):
            rejected({**files, file: b"forbidden"})
        for field in ("turn_records", "record_mode", "saved_seq", "lifecycle"):
            data = json.loads(files["session.json"])
            del data[field]
            rejected({**files, "session.json": json.dumps(data).encode()})
        for updates in ({"turn_records": 1}, {"turn_records": 3}, {"review_only": False}, {"review_format": 2}, {"record_mode": "generic"}, {"saved_seq": 0}):
            data = {**json.loads(files["session.json"]), **updates}
            rejected({**files, "session.json": json.dumps(data).encode()})
        rejected({k: v for k,v in files.items() if k != record_check.EXECUTION_HEAD})
        for updates in (dict(kind="plan"), dict(plan_id="A"), dict(decision="private"),
                        dict(args=dict(reason="private")), dict(context=dict(decision="private")), dict(action_digest=None)):
            first = {**record_check.ordered_rows(files, s["id"], v=2, mode="managed")[0], **updates}
            first["hash"] = record_check.digest(first)
            one = {record_check.EXECUTION_HEAD: json.dumps(dict(seq=1, hash=first["hash"])).encode(),
                   "executions/T0001.jsonl": (json.dumps(first)+"\n").encode()}
            with self.assertRaises(ValueError):
                record_check.ordered_rows(one, s["id"], v=2, mode="managed")

    def test_disk_failure_before_and_after_dispatch(self):
        self.start()
        send = Mock(return_value={"ok": True, "dispatched": True, "effect": "applied"})
        with patch.object(turn_records, "_replace", side_effect=OSError("full")):
            self.assertFalse(self.act("A", dispatch=send)["dispatched"])
        send.assert_not_called()
        with patch.object(turn_records, "_evidence", side_effect=OSError("full")):
            self.assertEqual(self.act("B", dispatch=send)["record_error"], "result_unverified")
        self.assertFalse(self.act("C", dispatch=send)["dispatched"])
        send.assert_called_once()

    def test_no_lease_in_any_game_artifact(self):
        s = self.start()
        self.assertEqual(next(g for g in fixture.run(["list"])[1]["games"]
                              if g["id"] == s["id"])["record_mode"], "managed")
        secret = "private-test-lease"
        result = dict(ok=True, effect="applied", dispatched=True, dialog=dict(fixture.dialog("研究"), lease=secret),
                      lease={"id": secret})
        self.board["lease"] = {"client": secret, "idle_s": 0}
        with patch.dict(os.environ, CIV2AGENT_LEASE=secret):
            self.assertEqual(self.act("A", dispatch=lambda: result)["record_seq"], 2)
            pipe.log_session("move", {"lease": secret}, result)
            self.pause()
        files = self.files()
        self.assertNotIn(secret.encode(), b"".join(files.values()))
        archive.inspect(files, s["id"], None)

    @unittest.skipUnless(os.name == "posix", "POSIX client")
    def test_offline_sync_review_and_mode_pin(self):
        s = self.start("generic")
        files = self.files()
        with tempfile.TemporaryDirectory() as tmp:
            def download(data):
                with patch.object(archive, "fetch", return_value=(data, "a"*64)):
                    return archive.sync(tmp, s["id"], "http://test")
            download(files)
            updated = {**json.loads(files["session.json"]), "record_mode": "managed"}
            with self.assertRaisesRegex(ValueError, "mode changed"):
                download({**files, "session.json": json.dumps(updated).encode()})
            self.act("A", digest="")
            self.pause()
            download(self.files())
            report = archive.review(tmp, s["id"], 1)
            self.assertEqual(report["executions"]["seq"], 2)
            self.assertEqual(report["turns"][0]["execution_count"], 2)
            self.assertNotIn("decisions", report["turns"][0])
