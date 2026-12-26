"""Exercise the real checkpoint writer, execution chain and recovery with a simulated native game."""
import errno
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import test_session as fixture
import test_turn_records
import civ2archive
from civ2lib import atomic, checkpoint_commit, commands, saves, store, turn_records


def sharing_violation(code):
    exc = PermissionError(errno.EACCES, "busy")
    exc.winerror = code
    return exc


class WindowsPublication(unittest.TestCase):
    """Drive the actual Windows decision path even on non-Windows test hosts."""

    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.source = Path(folder.name) / "staged"
        self.target = Path(folder.name) / "会话🌱.json"
        self.source.write_bytes(b"new")
        self.target.write_bytes(b"old")

    def publish(self):
        with patch.object(atomic.time, "sleep"):
            atomic._publish_windows(self.source, self.target)

    def test_extended_only_after_access_denied_and_when_replacing(self):
        replace = os.replace
        with patch.object(os, "replace", side_effect=sharing_violation(5)) as normal, \
                patch.object(atomic, "_replace_shared", side_effect=lambda a, b: replace(a, b) or True) as extended:
            self.publish()
            normal.assert_called_once()
            extended.assert_called_once_with(self.source, self.target)
        self.assertEqual(self.target.read_bytes(), b"new")
        self.assertFalse(self.source.exists())

    def test_unsupported_system_keeps_plain_retry(self):
        replace = os.replace
        errors = iter((5, 5, 32))

        def busy(a, b):
            error = next(errors, None)
            if error:
                raise sharing_violation(error)
            return replace(a, b)

        with patch.object(os, "replace", side_effect=busy) as normal, \
                patch.object(atomic, "_replace_shared", return_value=False) as extended:
            self.publish()
            extended.assert_called_once()
            self.assertEqual(normal.call_count, 4)
        self.assertEqual(self.target.read_bytes(), b"new")

    def test_true_lock_saturates_only_one_retry_budget(self):
        with patch.object(os, "replace", side_effect=sharing_violation(5)) as normal, \
                patch.object(atomic, "_replace_shared", side_effect=sharing_violation(32)) as extended:
            with self.assertRaises(PermissionError) as stopped:
                self.publish()
            self.assertEqual(stopped.exception.winerror, 32)
            self.assertEqual((normal.call_count, extended.call_count), (8, 8))
        self.assertEqual(self.target.read_bytes(), b"old")
        self.assertEqual(self.source.read_bytes(), b"new")

    def test_no_extension_for_a_changed_destination(self):
        def conflict(a, b):
            b.write_bytes(b"another generation")
            raise sharing_violation(5)

        with patch.object(os, "replace", side_effect=conflict), patch.object(atomic, "_replace_shared") as extended:
            with self.assertRaises(FileExistsError):
                self.publish()
            extended.assert_not_called()
        self.assertEqual(self.target.read_bytes(), b"another generation")

    def test_no_extension_for_a_new_file_or_native_lock_error(self):
        for code in (32, 33, 5):
            if code == 5:
                self.target.unlink()
            with self.subTest(code=code), patch.object(os, "replace", side_effect=sharing_violation(code)), \
                    patch.object(atomic, "_replace_shared") as extended:
                with self.assertRaises(PermissionError):
                    self.publish()
                extended.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows-only native lock check")
    def test_windows_reader_denying_delete_is_respected(self):
        with self.target.open("rb") as observer:
            with self.assertRaises(PermissionError):
                self.publish()
            self.assertEqual(observer.read(), b"old")
        self.assertEqual(self.target.read_bytes(), b"old")
        self.publish()
        self.assertEqual(self.target.read_bytes(), b"new")


class CheckpointCommit(unittest.TestCase):
    def setUp(self):
        self.turn = test_turn_records.TurnRecords()
        self.turn.setUp()
        self.addCleanup(self.turn.doCleanups)
        self.path = self.turn.path
        self.turn.session["created"] = store.now()
        store.save(self.path, self.turn.session)
        self.marker = store.checkpoint_path(self.path)
        self.board = fixture.recording_board(2)
        self.args = self.turn.host.expected("checkpoint") + ["--expected-turn", "2"]

    def live(self):
        return self.turn.host.game(dict(ok=True, in_game=True), self.board)

    def interrupted(self, stage):
        original = atomic.replace

        def write(path, data, staging=None):
            if path.name == stage:
                raise OSError(errno.ENOSPC, "interrupted")
            return original(path, data, staging)

        with self.live(), patch.object(atomic, "replace", side_effect=write), \
                patch.object(saves, "save_game", wraps=saves.save_game) as native:
            result = self.turn.act("advance", self.turn.advance)
            native.assert_called_once()
        self.assertTrue(result["ok"] and result["turn_advanced"])
        cp = result["checkpoint"]
        self.assertFalse(cp["verified"])
        self.assertTrue(cp["pending"])
        self.assertEqual(cp["stage"], "save_attempt")
        self.assertEqual(cp["io_error"]["errno"], errno.ENOSPC)
        self.assertTrue(self.marker.is_file())
        self.assertEqual(store.load(self.path)["turn"], 1)
        self.assertEqual([r["kind"] for r in self.turn.rows()], ["intent", "result", "arrival"])

    def finish(self):
        before = self.turn.rows()
        with self.live(), patch.object(saves, "save_game") as native, patch.object(saves, "load_game") as load:
            code, result = fixture.run(self.args)
            self.assertEqual(code, 0, result)
            self.assertTrue(result["verified"])
            self.assertEqual(result["latest_save"], "T0002.SAV")
            self.assertFalse(self.marker.exists())
            self.assertIsNone(fixture.run(self.args)[1]["saved"])
            native.assert_not_called()
            load.assert_not_called()
        self.assertEqual(before, self.turn.rows())
        self.assertEqual([v["turn"] for v in store.read_jsonl(self.path / "turns.jsonl")], [1, 2])
        files = {f.relative_to(self.path).as_posix(): f.read_bytes() for f in self.path.rglob("*")
                 if f.is_file() and "backup" not in f.parts}
        session = civ2archive.inspect(files, self.path.name, None)
        self.assertEqual((session["turn"], session["saved_seq"], session["saved_hash"]), (2, 3, before[-1]["hash"]))

    def test_readers_cannot_force_duplicate_saves(self):
        replace = os.replace
        errors = [5, 32, 33]

        def conflict(src, dest):
            if Path(dest).name == "session.json" and errors:
                raise sharing_violation(errors.pop())
            return replace(src, dest)

        with self.live(), patch.object(os, "replace", side_effect=conflict), \
                patch.object(saves, "save_game", wraps=saves.save_game) as native:
            result = self.turn.act("advance", self.turn.advance)
            self.assertTrue(result["checkpoint"]["verified"], result)
            native.assert_called_once()
        self.assertFalse(self.marker.exists())
        self.assertEqual(errors, [])
        self.assertEqual(len(self.turn.rows()), 3)

    def test_prepared_publication_survives_original_retry_budget(self):
        replace = atomic.replace
        attempts = []
        dispatch = Mock(wraps=self.turn.advance)

        def conflict(path, data, staging=None):
            if path.name == "session.json":
                attempts.append(data)
                if len(attempts) == 1:
                    self.board.update(notice=dict(title="消息", text="本回合"), background=False,
                                      lease=dict(client="test", idle_s=5))
                    raise sharing_violation(32)
            return replace(path, data, staging)

        with self.live(), patch.object(atomic, "replace", side_effect=conflict), \
                patch.object(saves, "save_game", wraps=saves.save_game) as native:
            result = self.turn.act("advance", dispatch)
            self.assertTrue(result["checkpoint"]["verified"], result)
            self.assertEqual(result["checkpoint"]["saved"], "T0002.SAV")
            native.assert_called_once()
            dispatch.assert_called_once()
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0], attempts[1])
        self.assertFalse(self.marker.exists())
        self.assertEqual(store.load(self.path)["turn"], 2)
        self.assertEqual(len(self.turn.rows()), 3)

    def test_near_deadline_stops_after_original_attempt(self):
        replace = atomic.replace
        clock = Mock(return_value=1)

        def conflict(path, data, staging=None):
            if path.name == "session.json":
                clock.return_value = 91
                raise sharing_violation(5)
            return replace(path, data, staging)

        with self.live(), patch.object(atomic, "replace", side_effect=conflict), \
                patch.object(saves.time, "monotonic", clock), \
                patch.object(checkpoint_commit, "publish", wraps=checkpoint_commit.publish) as publication:
            result = self.turn.act("advance", self.turn.advance)
            self.assertFalse(result["checkpoint"]["verified"])
            publication.assert_called_once()
        self.finish()

    def test_stubborn_conflict_keeps_evidence_and_bounds_retries(self):
        replace = os.replace
        attempts = []

        def conflict(src, dest):
            if Path(dest).name == "session.json":
                attempts.append(src)
                raise sharing_violation(32)
            return replace(src, dest)

        with self.live(), patch.object(os, "replace", side_effect=conflict), \
                patch.object(saves, "save_game", wraps=saves.save_game) as native:
            result = self.turn.act("advance", self.turn.advance)
            native.assert_called_once()
            self.assertEqual(result["checkpoint"]["io_error"]["winerror"], 32)
        self.assertLessEqual(len(attempts), 16)
        self.assertEqual(len(set(attempts)), 2)
        self.finish()

    def test_interrupted_session_keeps_original_tips_until_bound_recovery(self):
        self.interrupted("session.json")
        immutable = {f: f.read_bytes() for f in self.path.rglob("*") if f.is_file() and f.name not in
                     ("session.json", "log.jsonl")}
        self.assertTrue((self.path / "saves/T0002.SAV").exists())
        self.assertTrue((self.path / "snapshots/T0002.json.gz").exists())
        self.assertNotIn(b"private-token", self.marker.read_bytes())
        with self.live(), patch.object(saves, "save_game") as native:
            before = self.marker.read_bytes()
            self.assertEqual(fixture.run(["status"])[0], 0)
            self.assertEqual(self.marker.read_bytes(), before)
            for args in (["checkpoint"], self.args[:-2], self.args + ["--settle-pending", "4242", "3", self.turn.rows()[-1]["hash"]],
                         ["resume", str(self.path)]):
                self.assertNotEqual(fixture.run(args)[0], 0, args)
            rejected = Mock()
            self.assertFalse(self.turn.act("fresh", rejected, "move")["dispatched"])
            rejected.assert_not_called()
            native.assert_not_called()
        self.finish()
        self.assertTrue(all(f.read_bytes() == blob for f, blob in immutable.items()))

    def test_interrupted_turn_index(self):
        self.interrupted("turns.jsonl")
        self.finish()

    def test_interrupted_snapshot(self):
        self.interrupted("T0002.json.gz")
        self.finish()

    def test_interrupted_before_native_rename(self):
        rename = Path.rename
        def fail(file, dest):
            if dest.name == "T0002.SAV":
                raise OSError("interrupted")
            return rename(file, dest)
        with self.live(), patch.object(Path, "rename", fail):
            self.assertFalse(self.turn.act("advance", self.turn.advance)["checkpoint"]["verified"])
        self.assertFalse((self.path / "saves/T0002.SAV").exists())
        self.assertTrue(self.marker.exists())
        self.finish()

    def test_failure_after_session_publish_only_needs_to_complete_journal(self):
        unlink = Path.unlink
        def fail(file, **kwargs):
            if file == self.marker:
                raise OSError("interrupted")
            return unlink(file, **kwargs)
        with self.live(), patch.object(Path, "unlink", fail):
            self.assertFalse(self.turn.act("advance", self.turn.advance)["checkpoint"]["verified"])
        self.assertTrue(self.marker.exists())
        self.assertEqual(store.load(self.path)["turn"], 2)
        before = (self.path / "session.json").stat().st_ino
        self.finish()
        self.assertEqual(before, (self.path / "session.json").stat().st_ino)

    def test_recovery_rejects_tampered_files_or_changed_lock_without_writing(self):
        self.interrupted("session.json")
        for file in (self.marker, store.lock_path(), self.path / "turns.jsonl", self.path / "saves/T0002.SAV",
                     self.path / "saves/T0001.SAV", self.path / "executions/head.json",
                     self.path / "snapshots/T0002.json.gz", self.path / "session.json"):
            original = file.read_bytes()
            changed = original + b" "
            if file.name == "head.json":
                changed = b'{"seq":0,"hash":""}'
            with self.subTest(name=file.name), self.live(), patch.object(saves, "save_game") as native:
                file.write_bytes(changed)
                self.assertNotEqual(fixture.run(self.args)[0], 0)
                native.assert_not_called()
                self.assertEqual(file.read_bytes(), changed)
                self.assertTrue(self.marker.exists())
                file.write_bytes(original)
        self.finish()

    def test_no_recovery_after_lock_transfer_or_when_live_state_changes(self):
        self.interrupted("session.json")
        with patch.dict(self.board["civ"], gold=0), self.live(), patch.object(saves, "save_game") as native:
            self.assertNotEqual(fixture.run(self.args)[0], 0)
            native.assert_not_called()
        with self.live(), turn_records.reserve(self.path, store.load(self.path)):
            self.assertEqual(fixture.run(self.args)[1]["error"], "busy")
        with self.live():
            lock = store.lock_path()
            before = lock.read_bytes()
            s = self.path / "session.json"
            old = s.read_bytes()
            for file in (lock, s):
                store.write_json(file, dict(json.loads(file.read_bytes()), instance_id="0" * 32))
            with patch.object(saves, "save_game") as native:
                self.assertNotEqual(fixture.run(self.turn.host.expected("checkpoint") + ["--expected-turn", "2"])[0], 0)
                native.assert_not_called()
            lock.write_bytes(before)
            s.write_bytes(old)
        self.finish()

    def test_save_without_receipt_is_never_adopted_or_repeated(self):
        with self.live(), patch.object(checkpoint_commit, "prepare", side_effect=OSError("interrupted")):
            self.assertFalse(self.turn.act("advance", self.turn.advance)["checkpoint"]["verified"])
        self.assertTrue(self.marker.exists())
        self.assertTrue(list((self.path / "saves").glob("s*.SAV")))
        with self.live(), patch.object(saves, "save_game") as native:
            self.assertNotEqual(fixture.run(self.args)[0], 0)
            native.assert_not_called()
        self.assertEqual(store.load(self.path)["turn"], 1)
        self.assertFalse((self.path / "saves/T0002.SAV").exists())

    def test_old_tmp_not_a_journal(self):
        old = self.path / "session.json.tmp"
        old.write_bytes(b"previous version")
        with self.live(), patch.object(saves, "save_game") as native:
            self.assertNotEqual(fixture.run(self.args)[0], 0)
            native.assert_not_called()
        self.assertEqual(old.read_bytes(), b"previous version")
        self.assertFalse(self.marker.exists())

    def test_direct_save_cannot_change_history_or_race_checkpoint(self):
        args = SimpleNamespace(file="T0001.SAV", overwrite=True)
        with patch.object(commands, "save_game") as native:
            self.assertEqual(commands.local_save(args, 1)[1]["error"], "session_policy")
            args.file = "new.SAV"
            with turn_records.reserve(self.path, self.turn.session), self.assertRaises(store.SessionError):
                commands.local_save(args, 1)
            self.interrupted("session.json")
            with self.assertRaises(store.SessionError):
                commands.local_save(args, 1)
            native.assert_not_called()

    def test_protective_pause_reuses_prepared_save_without_second_input(self):
        self.interrupted("session.json")
        args = ["close", *self.args[1:], "--keep-running"]
        with self.live(), patch.object(fixture.session, "game_running", return_value=True), \
                patch.object(saves, "save_game") as native:
            code, reply = fixture.run(args)
            self.assertEqual(code, 0, reply)
            self.assertTrue(reply["pause_verified"])
            self.assertEqual(reply["latest_save"], "T0002.SAV")
            native.assert_not_called()
            self.assertFalse(self.marker.exists())

    def test_pause_crash_preserves_the_original_pause_file_and_generation(self):
        self.board = fixture.recording_board(1)
        self.board["civ"]["gold"] += 1
        args = self.turn.host.expected("close") + ["--expected-turn", "1", "--keep-running"]
        replace = atomic.replace
        def fail(path, *a):
            if path.name == "session.json":
                raise OSError("interrupted")
            return replace(path, *a)
        with self.live(), patch.object(fixture.session, "game_running", return_value=True), \
                patch.object(atomic, "replace", side_effect=fail):
            self.assertNotEqual(fixture.run(args)[0], 0)
        prior = checkpoint_commit.prepared(self.path)["session"]
        self.assertEqual(prior["latest_save"], "P0001.SAV")
        with self.live(), patch.object(fixture.session, "game_running", return_value=True), \
                patch.object(saves, "save_game") as native:
            self.assertNotEqual(fixture.run(["checkpoint", *args[1:-1]])[0], 0)
            code, reply = fixture.run(args)
            self.assertEqual(code, 0, reply)
            self.assertTrue(reply["pause_verified"])
            self.assertEqual(store.load(self.path)["pause"], prior["pause"])
            native.assert_not_called()

    def test_unfinished_save_blocks_exited_restore_and_other_pending_work(self):
        self.interrupted("session.json")
        with patch.object(fixture.session, "game_running", return_value=False), \
                patch.object(fixture.session, "transact", return_value={"error": "not_connected"}), \
                patch.object(fixture.session, "reconcile") as restore:
            self.assertNotEqual(fixture.run(["close", *self.args[1:-1], "1"])[0], 0)
            restore.assert_not_called()
        other = self.path.parent / (".turn-" + self.path.name + ".pending")
        other.write_bytes(turn_records._encode(self.turn.rows()[-1]))
        with self.live(), patch.object(fixture.session, "game_running", return_value=True):
            self.assertNotEqual(fixture.run(["close", *self.args[1:], "--keep-running"])[0], 0)
            self.assertTrue(other.exists() and self.marker.exists())
        other.unlink()
        self.finish()

    @unittest.skipUnless(os.name == "nt", "Windows-only share-delete check")
    def test_windows_sharing_can_coexist_with_observation(self):
        path = self.path / "session.json"
        old = path.read_bytes()
        fdopen = os.fdopen
        def observer(fd, mode, *args, **kwargs):
            stream = fdopen(fd, mode, *args, **kwargs)
            if mode == "rb":
                atomic.replace(path, b"new")
            return stream
        with patch.object(os, "fdopen", side_effect=observer):
            self.assertEqual(atomic.read(path), old)
            self.assertEqual(path.read_bytes(), b"new")


class InitialSave(unittest.TestCase):
    def test_first_turn_can_finish_without_second_redirect_or_save(self):
        host = fixture.MatchIdentity()
        host.setUp()
        self.addCleanup(host.tearDown)
        host.managed(redirected=False)
        args = host.expected("checkpoint") + ["--expected-turn", "1"]
        board = fixture.recording_board(1)
        replace = atomic.replace

        def stop(path, data, staging=None):
            if path.name == "session.json":
                raise OSError("interrupted")
            return replace(path, data, staging)

        with host.game(dict(ok=True, in_game=True), board), \
                patch.object(saves, "load_game", side_effect=lambda f: dict(ok=True, file=str(f))) as load, \
                patch.object(saves, "save_game", wraps=saves.save_game) as native:
            with patch.object(atomic, "replace", side_effect=stop):
                self.assertNotEqual(fixture.run(args)[0], 0)
            self.assertFalse(host.saved()["redirected"])
            code, reply = fixture.run(args)
            self.assertEqual(code, 0, reply)
            self.assertTrue(reply["verified"] and reply["redirected"])
            self.assertEqual(host.saved()["saves"], ["T0001.SAV"])
            self.assertEqual(native.call_count, 2)
            load.assert_called_once()
