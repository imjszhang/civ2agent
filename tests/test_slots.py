"""Offline isolation checks. No real game, Windows process or pipe is opened."""
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import civ2ctl
import civ2slot
import civ2session as session
from civ2lib import config, dialogs, pipe, setup_flow, slot_process, slot_profile, store
from slot_fixture import stock_image


def prepare(root, original):
    (root / "home" / "games").mkdir(parents=True)
    (root / "game").mkdir()
    slot_profile.filename(root).touch()
    for name in ("Civ2UIALauncher.exe", "Civ2UIA.dll"):
        (root / "game" / name).write_bytes(b"fixture")
    game = slot_profile.bind_profile(original.replace(civ2slot.MUTEX, b"Civ2AgentP1-"+root.name.encode()+b"_\0"), root)
    (root / "game" / "civ2.exe").write_bytes(game)
    (root / "slot.json").write_text(json.dumps(dict(version=2, profile=slot_profile.PROFILE, slot=root.name,
        source_sha256=hashlib.sha256(original).hexdigest(), exe_sha256=hashlib.sha256(game).hexdigest())), encoding="utf-8")
    return root


class SlotTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        original = stock_image(civ2slot.MUTEX)
        allow = patch.multiple(civ2slot, SIZE=len(original), STOCK={hashlib.sha256(original).hexdigest()})
        allow.start()
        self.addCleanup(allow.stop)
        self.a = prepare(base / "abcdef012345", original)
        self.b = prepare(base / "012345abcdef", original)
        env = patch.dict(os.environ, {config.SLOT_ENV: str(self.a)})
        env.start()
        self.addCleanup(env.stop)
        for name in ("CIV2AGENT_GAME", "CIV2AGENT_HOME", "CIV2AGENT_GAMES_DIR",
                     "CIV2_REQUEST_ID", "CIV2_EXPECTED_PID", "CIV2AGENT_LEASE"):
            os.environ.pop(name, None)
        self.selected = config.slot()
        self.identity = slot_process.Process(712, "134412351234567890")
        self.other = (self.b / "game" / "civ2.exe", slot_process.Process(745, "134412351234567891"))
        self.own = (self.selected.game / "civ2.exe", self.identity)

    def reserve(self, *, running=True):
        folder = self.selected.games / "match"
        (folder / "saves").mkdir(parents=True)
        game = dict(id="match", lifecycle=1, record_mode="generic", turn_records=2, status="starting")
        store.create(folder, game)
        session.begin_instance(folder, game)
        if running:
            game.update(game_pid=self.identity.pid, game_created=self.identity.created)
            store.save(folder, game)
        return folder, game

    def cli(self, command, *args):
        with redirect_stdout(io.StringIO()) as out:
            command(list(args))
        return json.loads(out.getvalue())

    def test_config_tools_and_no_dotenv_selector(self):
        self.assertEqual(config.data_home(), self.a / "home")
        self.assertEqual(config.games_dir(), self.a / "home" / "games")
        self.assertEqual(config.game_root(), self.a / "game")
        info = self.cli(civ2ctl.main, "config")
        self.assertEqual(info["pipe"], pipe.PIPE + "-" + self.a.name)
        self.assertEqual(info["civ_ini"], str(slot_profile.filename(self.a)))
        self.assertEqual(self.cli(civ2ctl.main, "tools")["slot_id"], self.a.name)
        os.environ.pop(config.SLOT_ENV)
        dotenv = self.a / "home" / ".env"
        dotenv.write_text(f"CIV2AGENT_SLOT_DIR={self.a}\nciv2agent_slot_dir={self.b}\n", encoding="utf-8")
        self.assertEqual(config.load_dotenv(dotenv), [])
        self.assertIsNone(config.slot())

    def test_invalid_root_or_changed_game_never_falls_back(self):
        for value in ("", self.a.name, str(self.a) + os.sep, str(self.a).upper(),
                      str(self.a / ".." / self.b.name), "//network/" + self.a.name):
            with self.subTest(value=value), patch.dict(os.environ, {config.SLOT_ENV: value}):
                self.assertFalse(self.cli(civ2ctl.main, "tools")["ok"])
                with self.assertRaises(config.GamePathError):
                    config.games_dir()
        for key in ("CIV2AGENT_GAME", "CIV2AGENT_HOME", "CIV2AGENT_GAMES_DIR"):
            with patch.dict(os.environ, {key: str(self.b)}):
                self.assertFalse(self.cli(civ2ctl.main, "config")["ok"])
        (self.selected.game / "civ2.exe").write_bytes(b"replacement")
        self.assertFalse(self.cli(session.main, "list")["ok"])

    def test_default_cannot_be_pointed_at_prepared_copy_or_existing_match(self):
        folder, game = self.reserve()
        os.environ.pop(config.SLOT_ENV)
        with patch.object(session, "transact") as send:
            for key, path, lookup in (("CIV2AGENT_GAME", self.selected.game, config.game_root),
                                      ("CIV2AGENT_HOME", self.selected.home, config.data_home),
                                      ("CIV2AGENT_GAMES_DIR", self.selected.games, config.games_dir)):
                with self.subTest(key=key), patch.dict(os.environ, {key: str(path)}):
                    with self.assertRaises(config.GamePathError):
                        lookup()
                    self.assertFalse(self.cli(civ2ctl.main, "tools")["ok"])
                    self.assertFalse(self.cli(session.main, "list")["ok"])
            for op in ("setup", "status", "resume"):
                self.assertFalse(self.cli(session.main, op, str(folder))["ok"])
            self.assertFalse(self.cli(session.main, "close", "--expected-dir", str(folder))["ok"])
            send.assert_not_called()
        self.assertFalse((folder / "log.jsonl").exists())
        self.assertEqual(json.loads((folder / "session.json").read_text())["instance_id"], game["instance_id"])

    def test_launch_binds_receipt_before_first_input_and_clears_old_lifetime(self):
        folder, game = self.reserve(running=False)
        proc = Mock(returncode=0, stdout=f"CIV2AGENT_STARTED {self.a.name} 712 {self.identity.created}\r\n".encode())
        ready = dict(ok=True, process_independent=True, in_game=False)

        def input_request(request, **kwargs):
            self.assertEqual(store.require_active()[1]["game_created"], self.identity.created)
            return ready

        with patch.object(setup_flow, "LAUNCHER", self.own[0]), \
                patch.object(setup_flow.subprocess, "run", return_value=proc), \
                patch.object(slot_process, "current", return_value=self.identity), \
                patch.object(setup_flow, "wait_ready", return_value=ready), \
                patch.object(setup_flow, "transact", side_effect=input_request), \
                patch.object(setup_flow, "to_main_menu", return_value=True):
            session.open_menu(folder, game)
        self.assertEqual(store.load(folder)["game_pid"], self.identity.pid)
        store.lock_path().unlink()
        session.begin_instance(folder, game)
        self.assertNotIn("game_pid", store.load(folder))
        self.assertNotIn("game_created", store.load(folder))

    def test_stale_launch_does_not_dispatch_or_adopt_menu(self):
        folder, game = self.reserve(running=False)
        with patch.object(setup_flow, "LAUNCHER", self.own[0]), \
                patch.object(setup_flow.subprocess, "run") as run, \
                patch.object(slot_process, "current", return_value=self.identity), \
                patch.object(setup_flow, "wait_ready") as wait, patch.object(setup_flow, "transact") as send:
            for row in ("", f"{self.b.name} 712 {self.identity.created}", f"{self.a.name} 712 123"):
                run.return_value = Mock(returncode=0, stdout=f"CIV2AGENT_STARTED {row}\r\n".encode())
                with self.assertRaises(store.SessionError):
                    session.open_menu(folder, game)
            wait.assert_not_called()
            send.assert_not_called()
            with self.assertRaises(store.SessionError):
                session.require_idle_slot(dict(ok=True, in_game=False))

    def test_process_probe_counts_only_this_copy_and_preserves_unknown(self):
        with patch.object(slot_process, "_check_launcher") as check, patch.object(slot_process, "_images") as images:
            images.return_value = [self.other]
            self.assertIs(dialogs.game_running(), False)
            images.return_value = [self.own, self.other]
            self.assertEqual(dialogs.game_pid(), 712)
            images.return_value.append((self.own[0], slot_process.Process(719, "22")))
            self.assertIsNone(dialogs.game_running())
            images.return_value = [(self.selected.game / "Civ2UIALauncher.exe", self.identity)]
            self.assertIsNone(dialogs.game_running())
            images.return_value = [self.other]
            check.side_effect = PermissionError()
            self.assertIsNone(dialogs.game_running())

    def test_racing_exits_discard_incomplete_snapshots(self):
        with patch.object(slot_process, "_check_launcher"), patch.object(slot_process, "_images") as images, \
                patch.object(slot_process.time, "sleep"):
            images.side_effect = [OSError(), [self.own]]
            self.assertIs(dialogs.game_running(), True)
            images.side_effect = [OSError(), [self.other]]
            self.assertIs(dialogs.game_running(), False)
            images.side_effect = PermissionError()
            self.assertIsNone(dialogs.game_running())

    def test_exit_waits_out_unknown_probe_without_resending(self):
        with patch.object(dialogs, "transact", side_effect=[{"ok": True, "in_game": False}, {"ok": True}]) as send, \
                patch.object(dialogs, "to_main_menu", return_value={"title": "menu"}), \
                patch.object(dialogs, "target", return_value={"op": "act"}), \
                patch.object(dialogs, "game_running", side_effect=[None, True, False, False]), \
                patch.object(dialogs.time, "sleep"):
            self.assertTrue(dialogs.quit_game(exit_program=True)["exited"])
            self.assertEqual(send.call_count, 2)

    def test_pipe_refuses_different_server_pid_reuse_and_unowned_writes(self):
        with patch.object(slot_process, "_check_launcher"), patch.object(slot_process, "_images") as scan, \
                patch.object(slot_process, "_image", return_value=self.own) as image, \
                patch.object(slot_process, "_server_pid", return_value=712) as pid:
            self.assertEqual(slot_process.verify(self.selected, None, {"op": "hello"}), 712)
            for op in ("act", "lease", "skip_intro", "end_turn", "events"):
                with self.assertRaises(slot_process.Unverified):
                    slot_process.verify(self.selected, None, {"op": op})
            self.reserve()
            self.assertEqual(slot_process.verify(self.selected, None, {"op": "act"}), 712)
            self.assertEqual(dialogs.game_pid(), 712)
            image.return_value = (self.own[0], slot_process.Process(712, "234"))
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(self.selected, None, {"op": "act"})
            self.assertIsNone(dialogs.game_pid())
            image.return_value = self.other
            pid.return_value = 745
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(self.selected, None, {"op": "act"})
            scan.assert_not_called()

    def test_each_request_checks_only_its_connected_server(self):
        self.reserve()
        with patch.object(slot_process, "_check_launcher") as launch, \
                patch.object(slot_process, "_server_pid", return_value=712), \
                patch.object(slot_process, "_image", return_value=self.own) as image, \
                patch.object(slot_process, "_images", side_effect=AssertionError("full scan")):
            for op in ("hello", "menu", "snapshot", "lease", "act", "end_turn"):
                self.assertEqual(slot_process.verify(self.selected, None, {"op": op, "expected_pid": 712}), 712)
            self.assertEqual([c.args for c in image.call_args_list], [(712,)] * 6)
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(self.selected, None, {"op": "act", "expected_pid": 745})
            image.return_value = (self.other[0], self.identity)
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(self.selected, None, {"op": "act"})
            image.return_value = self.own
            launch.side_effect = (None, slot_process.Unverified("launch changed"))
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(self.selected, None, {"op": "act"})

    def test_idle_hint_never_confirms_an_active_or_uncertain_slot(self):
        with patch.object(slot_process, "_mutex_present", return_value=False) as mutex, \
                patch.object(slot_process, "_images", side_effect=AssertionError("full scan")):
            self.assertTrue(slot_process.absence_hint(self.selected))
            for result in ([True], [False, True], [False, False, True], [PermissionError()]):
                mutex.side_effect = result
                self.assertFalse(slot_process.absence_hint(self.selected))
            mutex.side_effect = None
            self.reserve()
            self.assertFalse(slot_process.absence_hint(self.selected))

    def test_default_pipe_must_match_the_configured_installation(self):
        os.environ.pop(config.SLOT_ENV)
        with patch.object(config, "game_root", return_value=self.selected.game), \
                patch.object(store, "live_lock", return_value=None), \
                patch.object(slot_process, "_check_launcher"), \
                patch.object(slot_process, "_server_pid", return_value=712), \
                patch.object(slot_process, "_image", return_value=self.own) as image, \
                patch.object(pipe, "open", create=True) as opened:
            self.assertEqual(slot_process.verify(None, None, {"op": "hello"}), 712)
            image.return_value = (self.other[0], self.identity)
            reply = pipe.exchange({"op": "act"}, 0)
            self.assertEqual(reply["error"], "wrong_game")
            self.assertFalse(reply["dispatched"])
            opened.return_value.write.assert_not_called()

    def test_default_reused_menu_binds_lifetime_before_first_input(self):
        os.environ.pop(config.SLOT_ENV)
        root = self.a.parent / "default"
        game = root / "install"
        game.mkdir(parents=True)
        image = game / "civ2.exe"
        image.write_bytes(b"default")
        os.environ["CIV2AGENT_GAME"] = str(game)
        os.environ["CIV2AGENT_HOME"] = str(root / "home")
        folder = config.games_dir() / "match"
        (folder / "saves").mkdir(parents=True)
        row = dict(id="match", lifecycle=1, record_mode="generic", turn_records=2, status="starting")
        store.create(folder, row)
        store.take_lock(folder, row)
        store.save(folder, row)
        ready = dict(ok=True, game_pid=self.identity.pid, in_game=False, process_independent=True)

        def menu(_timeout):
            self.assertEqual(store.require_active()[1]["game_created"], self.identity.created)
            self.assertEqual(slot_process.verify(None, None, {"op": "act"}), self.identity.pid)
            return {"title": "menu"}

        with patch.object(setup_flow, "transact", return_value=ready), \
                patch.object(setup_flow, "to_main_menu", side_effect=menu), \
                patch.object(slot_process, "_images", return_value=[(image, self.identity)]) as snapshot, \
                patch.object(slot_process, "_check_launcher"), \
                patch.object(slot_process, "_server_pid", return_value=self.identity.pid), \
                patch.object(slot_process, "_image", return_value=(image, self.identity)) as probe:
            self.assertEqual(slot_process.verify(None, None, {"op": "hello"}), self.identity.pid)
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(None, None, {"op": "act"})
            snapshot.return_value.append((image, self.other[1]))
            with self.assertRaises(store.SessionError):
                session.open_menu(folder, row)
            self.assertNotIn("game_created", store.require_active()[1])
            snapshot.return_value.pop()
            session.open_menu(folder, row)
            probe.return_value = (image, slot_process.Process(self.identity.pid, "123"))
            with self.assertRaises(slot_process.Unverified):
                slot_process.verify(None, None, {"op": "act"})
            with self.assertRaises(store.SessionError):
                session.bind_process(row, dict(ready, game_pid=999), starting=True)

    def test_default_discovery_ignores_only_verified_independent_copies(self):
        os.environ.pop(config.SLOT_ENV)
        with patch.object(config, "game_root", return_value=self.selected.game), \
                patch.object(slot_process, "_check_launcher"), \
                patch.object(slot_process, "_images", return_value=[self.other]) as images, \
                patch.object(slot_process, "_stock_copy", return_value=True) as approved:
            self.assertIs(dialogs.game_running(), False)
            images.return_value = [self.own, self.other]
            self.assertIs(dialogs.game_running(), True)
            approved.return_value = False
            self.assertIsNone(dialogs.game_running())
            approved.return_value = True
            (self.b / "slot.json").unlink()
            self.assertIsNone(dialogs.game_running())

    def test_pipe_wire_and_response_binding(self):
        hello = dict(ok=True, protocol=6, player_view=1, action_paths=1, background=True, game_pid=712)
        with patch.object(pipe, "open", create=True) as opened, patch.object(slot_process, "verify", return_value=712) as guard:
            stream = opened.return_value
            for row in (hello, dict(hello, slot_id=self.b.name), dict(hello, slot_id=self.a.name, game_pid=549)):
                stream.read.return_value = (json.dumps(row) + "\n").encode()
                self.assertEqual(pipe.exchange({"op": "hello"}, 0)["error"], "wrong_game")
            stream.read.return_value = (json.dumps(dict(hello, slot_id=self.a.name)) + "\n").encode()
            self.assertTrue(pipe.exchange({"op": "hello"}, 0)["ok"])
            self.assertEqual(opened.call_args.args[0], pipe.PIPE + "-" + self.a.name)
            self.assertEqual(json.loads(stream.write.call_args.args[0])["slot_id"], self.a.name)
            stream.write.reset_mock()
            guard.side_effect = slot_process.Unverified()
            self.assertFalse(pipe.exchange({"op": "act"}, 0)["dispatched"])
            self.assertFalse(pipe.exchange({"op": "act", "slot_id": self.b.name}, 0)["dispatched"])
            stream.write.assert_not_called()

    def test_conflict_precedes_lease_and_replay_cannot_mix_slots(self):
        record = self.a.parent / "record.jsonl"
        with patch.dict(os.environ, {"CIV2AGENT_LEASE": "lease", "CIV2_REQUEST_ID": "r1"}), \
                patch.object(pipe, "exchange") as exchange:
            result = pipe.transact({"op": "act", "name": "move", "slot_id": self.b.name})
            self.assertFalse(result["dispatched"])
            self.assertFalse(self.cli(civ2ctl.main, "--record", str(record), "status")["ok"])
            self.assertFalse(record.exists())
            self.assertFalse(self.cli(civ2ctl.main, "replay", str(record))["ok"])
            os.environ.pop(config.SLOT_ENV)
            record.write_text('{"op":"hello"}\n{"request":{"op":"act","slot_id":"abcdef012345"}}\n',
                              encoding="utf-8")
            self.assertFalse(self.cli(civ2ctl.main, "replay", str(record))["ok"])
            exchange.assert_not_called()

    def test_foreign_paths_cannot_be_read_logged_or_used_as_saves(self):
        other = self.b / "home" / "games" / "match"
        (other / "saves").mkdir(parents=True)
        (other / "session.json").write_text("{}", encoding="utf-8")
        with patch.object(session, "transact") as send:
            for op in ("status", "setup", "resume"):
                self.assertEqual(self.cli(session.main, op, str(other))["error"], "wrong_game")
            self.assertFalse((other / "log.jsonl").exists())
            folder, _ = self.reserve()
            self.assertEqual(self.cli(session.main, "close", "--expected-dir", str(other))["error"], "wrong_game")
            send.assert_not_called()
        with patch.object(dialogs, "transact") as send:
            with self.assertRaises(store.SessionError):
                dialogs.save_game(other / "saves" / "T0001.SAV")
            send.assert_not_called()
        linked = folder / "saves" / "T0001.SAV"
        os.link(other / "session.json", linked)
        with self.assertRaises(store.SessionError):
            store.check_save_path(folder, linked)
        foreign = dict(store.live_lock(), dir=str(other))
        store.write_json(store.lock_path(), foreign)
        with self.assertRaises(store.SessionError):
            store.live_lock()

    def test_recovery_requires_absence_in_this_slot_and_preserves_other_files(self):
        own = self.selected.game / "CIV2.DAT"
        other = self.b / "game" / "CIV2.DAT"
        own.write_bytes(b"original")
        other.write_bytes(b"other")
        _, game = self.reserve()
        own.write_bytes(b"changed")
        args = ("recover-exited", "--expected-id", "match", "--expected-instance", game["instance_id"])
        with patch.object(session, "transact", return_value={"ok": False, "error": "not_connected"}), \
                patch.object(slot_process, "_check_launcher"), patch.object(slot_process, "_images") as images:
            images.return_value = [self.own, self.other]
            self.assertFalse(self.cli(session.main, *args)["ok"])
            self.assertEqual(own.read_bytes(), b"changed")
            self.assertTrue(store.live_lock())
            images.return_value = [self.other]
            result = self.cli(session.main, *args)
            self.assertTrue(result["ok"], result)
            self.assertTrue(result["restored"] and result["exited"] and result["unlocked"])
            self.assertIsNone(store.live_lock())
            self.assertEqual(own.read_bytes(), b"original")
            self.assertEqual(other.read_bytes(), b"other")
