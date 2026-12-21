#!/usr/bin/env python3
"""Offline tests for cli/civ2ctl.py: run without the game.

python -m unittest discover -s civ2agent/tests -p "test_*.py"
"""

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

CLI = Path(__file__).resolve().parents[1] / "cli" / "civ2ctl.py"
spec = importlib.util.spec_from_file_location("civ2ctl", CLI)
civ2ctl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(civ2ctl)
import civ2lib.commands as ctlcommands
import civ2lib.config as ctlconfig
import civ2lib.pipe as ctlpipe


def build(argv):
    """The pipe request a command line turns into, without sending it."""
    args = civ2ctl.build_parser().parse_args(argv)
    command = civ2ctl.BY_NAME[args.cmd]
    return command.build(command, args)


def run_cli(argv, pipe=r"\\.\pipe\civ2agent-test-absent"):
    """Exit code and parsed stdout of one call, against a pipe nobody serves."""
    old = ctlpipe.PIPE
    ctlpipe.PIPE = pipe
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            code = civ2ctl.main(argv)
    finally:
        ctlpipe.PIPE = old
    lines = out.getvalue().splitlines()
    return code, [json.loads(line) for line in lines]


class RequestMapping(unittest.TestCase):
    def test_flags_become_pipe_fields(self):
        self.assertEqual(build(["move", "--unit", "3", "--x", "4", "--y", "2"]),
                         {"op": "act", "name": "move", "unit": 3, "x": 4, "y": 2})
        self.assertEqual(build(["order", "--unit", "1", "--order", "irrigate"]),
                         {"op": "act", "name": "order", "unit": 1, "order": "irrigate"})
        self.assertEqual(build(["respond", "--text", "确定", "--edit", "罗马"]),
                         {"op": "act", "name": "respond", "text": "确定", "edits": ["罗马"]})
        self.assertEqual(build(["respond", "--option", "0", "--edit", "60", "--edit", "40"]),
                         {"op": "act", "name": "respond", "option": 0, "edits": ["60", "40"]})
        self.assertEqual(build(["respond", "--file", r"D:\g\saves\T0001.SAV"]),
                         {"op": "act", "name": "respond", "file": r"D:\g\saves\T0001.SAV"})
        self.assertEqual(build(["found-city", "--unit", "0"]), {"op": "act", "name": "found_city", "unit": 0})
        self.assertEqual(build(["state"]), {"op": "snapshot"})
        self.assertEqual(build(["dialog"]), {"op": "menu"})
        self.assertEqual(build(["status"]), {"op": "hello"})

    def test_defaults_and_fixed_fields(self):
        self.assertEqual(build(["end-turn"]), {"op": "end_turn", "timeout_ms": 120000})
        self.assertEqual(build(["skip-intro"]), {"op": "skip_intro", "timeout_ms": 60000})
        self.assertEqual(build(["produce", "--city", "2", "--item", "战士"]),
                         {"op": "act", "name": "produce", "timeout_ms": 20000, "city": 2, "item": "战士"})
        self.assertEqual(build(["rates", "--tax", "4", "--science", "6"]),
                         {"op": "act", "name": "rates", "timeout_ms": 20000, "tax": 4, "science": 6})
        self.assertEqual(build(["revolt"]), {"op": "act", "name": "revolt"})

    def test_cli_only_params_stay_out_of_the_request(self):
        self.assertEqual(build(["state", "--out", "s.json"]), {"op": "snapshot"})
        self.assertEqual(build(["state", "--only", "civ,units"]), {"op": "snapshot", "omit_reports": True})
        self.assertEqual(build(["state", "--only", "reports"]), {"op": "snapshot"})
        self.assertEqual(build(["state", "--only", "civ,reports"]), {"op": "snapshot"})

    def test_overwrite_confirm_uses_the_caption_when_the_button_id_is_zero(self):
        dialog = {"via": "windows", "kind": "message", "options": [
            {"index": 0, "text": "是(Y)", "button": 0},
            {"index": 1, "text": "否(N)", "button": 0},
        ]}
        self.assertEqual(civ2ctl.overwrite_choice(dialog, True)["index"], 0)
        self.assertEqual(civ2ctl.overwrite_choice(dialog, False)["index"], 1)
        numbered = {"options": [
            {"index": 0, "text": "Yes", "button": 6},
            {"index": 1, "text": "No", "button": 7},
        ]}
        self.assertEqual(civ2ctl.overwrite_choice(numbered, True)["button"], 6)
        self.assertIsNone(civ2ctl.overwrite_choice({"options": []}, True))

    def test_state_only_keeps_the_named_parts(self):
        args = civ2ctl.build_parser().parse_args(["state", "--only", "civ"])
        full = {"ok": True, "in_game": True, "turn": 3, "year": -3900, "civ": {"gold": 5}, "units": [1], "tiles": [2]}
        self.assertEqual(civ2ctl.keep_fields(args, full),
                         {"ok": True, "in_game": True, "turn": 3, "year": -3900, "civ": {"gold": 5}})
        full.update(game_pid=105, dialog_id="105-4")
        kept = civ2ctl.keep_fields(args, full)
        self.assertEqual((kept["game_pid"], kept["dialog_id"]), (105, "105-4"))
        menu = {"ok": True, "in_game": False, "dialog": {"title": "x"}}
        self.assertEqual(civ2ctl.keep_fields(args, menu), menu)
        with self.assertRaises(civ2ctl.UsageError):
            build(["state", "--only", "civ,secrets"])


class Manifest(unittest.TestCase):
    def test_every_tool_is_a_command_with_the_same_parameters(self):
        manifest = civ2ctl.manifest()
        self.assertTrue(manifest["ok"])
        self.assertEqual(manifest["protocol"], civ2ctl.PROTOCOL)
        parser = civ2ctl.build_parser()
        subparsers = next(a for a in parser._actions if a.dest == "cmd").choices
        names = [tool["name"] for tool in manifest["tools"]]
        self.assertEqual(names, [c.name for c in civ2ctl.COMMANDS])
        for tool in manifest["tools"]:
            schema = tool["input_schema"]
            self.assertFalse(schema["additionalProperties"])
            flags = {a.dest for a in subparsers[tool["name"]]._actions}
            for prop in schema["properties"]:
                self.assertIn(prop, flags, f"{tool['name']}.{prop}")
            for prop in schema["required"]:
                self.assertIn(prop, schema["properties"])

    def test_cli_only_params_are_not_in_the_schema(self):
        state = next(t for t in civ2ctl.manifest()["tools"] if t["name"] == "state")
        self.assertNotIn("out", state["input_schema"]["properties"])
        self.assertIn("only", state["input_schema"]["properties"])

    def test_activate_uses_observed_dialog_option(self):
        activate = next(t for t in civ2ctl.manifest()["tools"] if t["name"] == "activate")
        description = activate["description"]
        for field in ("dialog", "options", "id", "index", "selected"):
            self.assertIn(field, description)
        self.assertNotIn("#index", description)

    def test_repeatable_flags_are_arrays(self):
        respond = next(t for t in civ2ctl.manifest()["tools"] if t["name"] == "respond")
        self.assertEqual(respond["input_schema"]["properties"]["edit"]["type"], "array")
        command, args = civ2ctl.call_args("respond", '{"option": 1, "edit": ["60", "40"]}')
        self.assertEqual(command.build(command, args), {"op": "act", "name": "respond", "option": 1, "edits": ["60", "40"]})
        with self.assertRaises(civ2ctl.UsageError):
            civ2ctl.call_args("respond", '{"option": 1, "edit": "60"}')

    def test_save_load_and_quit_are_player_actions(self):
        kinds = {t["name"]: t["kind"] for t in civ2ctl.manifest()["tools"]}
        for name in ("save-game", "load-game", "quit-game"):
            self.assertEqual(kinds[name], "act")


class CallArguments(unittest.TestCase):
    def test_call_builds_the_same_request_as_flags(self):
        command, args = civ2ctl.call_args("move", '{"unit": 3, "x": 4, "y": 2}')
        self.assertEqual(command.build(command, args), build(["move", "--unit", "3", "--x", "4", "--y", "2"]))
        command, args = civ2ctl.call_args("end-turn", "{}")
        self.assertEqual(command.build(command, args), {"op": "end_turn", "timeout_ms": 120000})

    def test_call_rejects_bad_arguments(self):
        for name, text in (("move", '{"unit": 1, "x": 2}'),          # missing y
                           ("move", '{"unit": true, "x": 2, "y": 3}'),  # bool is not an integer
                           ("move", '{"unit": 1, "x": 2, "y": 3, "z": 0}'),
                           ("order", '{"unit": 1, "order": "teleport"}'),
                           ("move", "[1, 2]"),
                           ("move", "{nope"),
                           ("nope", "{}")):
            with self.subTest(name=name, text=text):
                with self.assertRaises(civ2ctl.UsageError):
                    civ2ctl.call_args(name, text)


class ExitCodes(unittest.TestCase):
    def test_usage_errors_exit_2_with_json(self):
        for argv in (["respond"], ["respond", "--option", "1", "--text", "x"], ["move", "--unit", "1"],
                     ["produce", "--city", "1", "--item", "a", "--item-id", "2"], ["nope"],
                     ["call", "nope"]):
            with self.subTest(argv=argv):
                code, out = run_cli(argv)
                self.assertEqual(code, 2)
                self.assertEqual(len(out), 1)
                self.assertEqual(out[0]["error"], "usage")

    def test_old_names_point_to_the_new_ones(self):
        for argv, word in ((["hello"], "status"), (["snapshot", "-o", "x"], "state"), (["menu"], "dialog"),
                           (["act", "respond", "--button", "0"], "--option"), (["act", "move"], "move"),
                           (["act", "research", "--tech", "3"], "respond"), (["--timeout", "1", "hello"], "status")):
            with self.subTest(argv=argv):
                code, out = run_cli(argv)
                self.assertEqual(code, 2)
                self.assertIn(word, out[0]["reason"])

    def test_unreachable_game_exits_3_with_json(self):
        for argv in (["status"], ["--timeout", "0.3", "state"], ["move", "--unit", "1", "--x", "2", "--y", "2",
                                                                  "--timeout", "0.3"],
                     ["wait-ready", "--wait-s", "1"]):
            with self.subTest(argv=argv):
                code, out = run_cli(argv)
                self.assertEqual(code, 3)
                self.assertEqual(out[0]["error"], "not_connected")
                self.assertFalse(out[0]["ok"])

    @unittest.skipUnless(sys.platform == "win32", "named pipes")
    def test_a_pipe_held_by_another_client_is_a_timeout_not_a_closed_game(self):
        import ctypes
        import uuid
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateNamedPipeW.restype = wintypes.HANDLE
        kernel.CreateNamedPipeW.argtypes = [wintypes.LPCWSTR] + [wintypes.DWORD] * 6 + [wintypes.LPVOID]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        name = r"\\.\pipe\civ2agent-test-" + uuid.uuid4().hex
        server = kernel.CreateNamedPipeW(name, 3, 0, 1, 1 << 16, 1 << 16, 0, None)  # one instance, like the DLL
        holder = open(name, "r+b", buffering=0)
        old = ctlpipe.PIPE
        ctlpipe.PIPE = name
        try:
            held = ctlpipe.transact({"op": "hello"}, connect_s=0.3)
            self.assertEqual(held["error"], "timeout")
            self.assertEqual(ctlpipe.wait_ready(False, 0.6)["error"], "timeout")
        finally:
            ctlpipe.PIPE = old
            holder.close()
            kernel.CloseHandle(server)

    def test_tools_exits_0(self):
        code, out = run_cli(["tools"])
        self.assertEqual(code, 0)
        self.assertTrue(out[0]["ok"])

    def test_save_game_checks_the_file_name_before_the_game(self):
        with tempfile.TemporaryDirectory() as games:
            os.environ["CIV2AGENT_GAMES_DIR"] = games
            try:
                for argv in (["save-game", "--file", "relative.SAV"], ["save-game", "--file", os.path.join(games, "x.txt")],
                             ["save-game", "--file", os.path.join(games, "nope", "x.SAV")]):
                    with self.subTest(argv=argv):
                        code, out = run_cli(argv)
                        self.assertEqual((code, out[0]["error"]), (2, "usage"))
            finally:
                del os.environ["CIV2AGENT_GAMES_DIR"]


class Sessions(unittest.TestCase):
    """An active game session (games/.active) limits what the agent may do and logs each call."""

    def setUp(self):
        self.games = tempfile.TemporaryDirectory()
        root = Path(self.games.name)
        self.session = root / "20261024-0000-test"
        (self.session / "saves").mkdir(parents=True)
        from civ2lib.store import create
        self.record = dict(id=self.session.name, instance_id="abc", game_pid=125, record_mode="generic",
                           lifecycle=1, turn_records=2, status="active", identity={"human": 1})
        create(self.session, self.record)
        (root / ".active").write_text(json.dumps(dict(id=self.session.name, dir=str(self.session), instance_id="abc")))
        os.environ["CIV2AGENT_GAMES_DIR"] = self.games.name

    def tearDown(self):
        del os.environ["CIV2AGENT_GAMES_DIR"]
        self.games.cleanup()

    def log(self):
        path = self.session / "log.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def test_load_and_quit_are_refused_and_logged(self):
        for argv in (["load-game", "--file", str(self.session / "saves" / "T0001.SAV")], ["quit-game", "--exit"]):
            with self.subTest(argv=argv):
                code, out = run_cli(argv)
                self.assertEqual((code, out[0]["error"]), (1, "session_policy"))
        self.assertEqual([e["command"] for e in self.log()], ["load-game", "quit-game"])

    def test_locked_old_and_mixed_records_are_never_touched(self):
        session = self.session / "session.json"
        with mock.patch.object(ctlcommands, "transact") as pipe, \
                mock.patch.object(ctlcommands, "save_game") as save:
            for change in (dict(turn_records=1), dict(record_mode=None), dict(review_only=False),
                           dict(decisions={}), dict(strategy="private"), dict(request="private")):
                session.write_text(json.dumps({**self.record, **change}))
                before = session.read_bytes()
                for argv in (["end-turn"], ["save-game", "--file", "new.SAV"]):
                    code, result = run_cli(argv)
                    self.assertNotEqual(code, 0, result)
                self.assertEqual(session.read_bytes(), before)
                self.assertEqual(self.log(), [])
            session.write_text(json.dumps(self.record))
            (self.session / "agent").mkdir()
            self.assertNotEqual(run_cli(["end-turn"])[0], 0)
            self.assertEqual(self.log(), [])
            pipe.assert_not_called()
            save.assert_not_called()

    def test_saves_stay_in_the_session(self):
        code, out = run_cli(["save-game", "--file", os.path.join(self.games.name, "elsewhere.SAV")])
        self.assertEqual((code, out[0]["error"]), (1, "session_policy"))

    def test_respond_outside_a_started_match_is_refused(self):
        record = dict(self.record, status="failed", identity=None)
        (self.session / "session.json").write_text(json.dumps(record), encoding="utf-8")
        answered = []

        def answer(req, connect_s=10.0, *, window_action):
            self.assertFalse(window_action)
            answered.append(req)
            return {"ok": True}

        def no_screen(payload, connect_s=10.0):
            raise AssertionError("a match still being set up answers its start dialogs")

        with mock.patch.object(ctlcommands, "choose", answer), mock.patch.object(ctlcommands, "transact", no_screen):
            code, out = run_cli(["respond", "--option", "0"])
        self.assertEqual((code, len(answered)), (0, 1))
        record.update(status="active", identity={"civ": "罗马人", "leader": "凯撒", "human": 1, "difficulty": 5})
        (self.session / "session.json").write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        menu = {"title": "文明 II 多人游戏黄金版", "options": [{"index": 0, "text": "开始新游戏"}]}
        screens = iter([{"ok": True, "in_game": False, "dialog": menu}, {"ok": True, "in_game": True, "game_pid": 125, "dialog": None}])
        with mock.patch.object(ctlcommands, "choose", answer), \
                mock.patch.object(ctlcommands.turn_records, "act", lambda n, r, dispatch, p: dispatch()), \
                mock.patch.object(ctlcommands, "transact", lambda payload, connect_s=10.0: next(screens)):
            code, out = run_cli(["respond", "--option", "0"])
            self.assertEqual((code, out[0]["error"]), (1, "session_policy"))
            self.assertIn("文明 II 多人游戏黄金版", out[0]["reason"])
            self.assertEqual(len(answered), 1)
            code, out = run_cli(["respond", "--option", "0"])
        self.assertEqual((code, len(answered)), (0, 2))

    def test_expected_game_flags_and_log_correlation(self):
        instance = "f" * 32
        lock = {"id": self.session.name, "dir": str(self.session), "instance_id": instance}
        (self.session.parent / ".active").write_text(json.dumps(lock), encoding="utf-8")
        (self.session / "session.json").write_text(json.dumps(dict(self.record, **lock)), encoding="utf-8")
        args = ["end-turn", "--expected-id", self.session.name, "--expected-instance", instance, "--expected-turn", "4"]
        state = {"ok": True, "in_game": True, "game_pid": 125, "turn": 4}
        with mock.patch.dict(os.environ, {"CIV2_REQUEST_ID": "test:4.1", "CIV2AGENT_LEASE": "keep-secret"}), \
                mock.patch.object(ctlcommands.turn_records, "act", lambda n, r, dispatch, p: dispatch()), \
                mock.patch.object(ctlcommands, "transact", side_effect=[state, {"ok": True}, dict(state, turn=5)]) as pipe:
            code, rows = run_cli(args)
        self.assertEqual(code, 0, rows)
        self.assertEqual([call.args[0]["op"] for call in pipe.call_args_list], ["snapshot", "end_turn", "snapshot"])
        self.assertTrue(rows[0]["action_applied"])
        entry = self.log()[-1]
        self.assertEqual(entry["request_id"], "test:4.1")
        self.assertEqual((entry["session_id"], entry["instance_id"]), (self.session.name, instance))
        self.assertEqual((entry["request"]["expected_pid"], entry["request"]["expected_turn"]), (125, 4))
        self.assertNotIn("keep-secret", json.dumps(entry))
        with mock.patch.dict(os.environ, {"CIV2_REQUEST_ID": "invalid to log"}), \
                mock.patch.object(ctlcommands, "transact") as pipe:
            code, rows = run_cli(args[:4] + ["previous"] + args[5:])
            self.assertEqual((code, rows[0]["error"], rows[0]["dispatched"]), (1, "wrong_game", False))
            pipe.assert_not_called()
        self.assertNotIn("request_id", self.log()[-1])

    def test_stale_dialog_fails_before_dispatch(self):
        lock = self.record
        (self.session / "session.json").write_text(json.dumps(lock), encoding="utf-8")
        current = {"ok": True, "in_game": True, "game_pid": 125, "dialog": {"title": "确认"}, "dialog_id": "101-2"}
        with mock.patch.object(ctlcommands, "choose") as choose, \
                mock.patch.object(ctlcommands, "transact", side_effect=[current, {"ok": False, "error": "timeout"}]):
            for error in ("stale_dialog", "timeout"):
                code, rows = run_cli(["respond", "--option", "0", "--dialog-id", "101-1"])
                self.assertNotEqual(code, 0)
                self.assertEqual((rows[0]["error"], rows[0]["effect"]), (error, "blocked"))
            choose.assert_not_called()

    def test_calls_are_logged_with_state_in_outline(self):
        run_cli(["--timeout", "0.2", "state"])
        entry = self.log()[-1]
        self.assertEqual((entry["command"], entry["request"]), ("state", {"op": "snapshot"}))
        self.assertEqual(entry["response"]["error"], "not_connected")
        outline = civ2ctl.summarize("state", {"ok": True, "in_game": True, "turn": 7, "year": -3500,
                                              "civ": {"gold": 30}, "units": [1, 2], "cities": [1], "tiles": [1] * 99})
        self.assertEqual(outline, {"ok": True, "turn": 7, "year": -3500, "gold": 30, "units": 2, "cities": 1,
                                   "dialog": None})


class GameRoot(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_file = ctlconfig.GAME_FILE
        self.old_env = os.environ.get("CIV2AGENT_GAME")
        os.environ.pop("CIV2AGENT_GAME", None)
        ctlconfig.GAME_FILE = Path(self.tmp.name) / "absent.json"

    def tearDown(self):
        ctlconfig.GAME_FILE = self.old_file
        if self.old_env is None:
            os.environ.pop("CIV2AGENT_GAME", None)
        else:
            os.environ["CIV2AGENT_GAME"] = self.old_env
        self.tmp.cleanup()

    def install(self, name):
        path = Path(self.tmp.name) / name
        path.mkdir()
        (path / "civ2.exe").write_bytes(b"")
        return path.resolve()

    def test_the_environment_wins_over_the_file_and_both_need_civ2(self):
        chosen = self.install("chosen")
        other = self.install("other")
        os.environ["CIV2AGENT_GAME"] = str(chosen)
        self.assertEqual(civ2ctl.game_root(), chosen)
        cfg = Path(self.tmp.name) / "game.json"
        cfg.write_text(json.dumps({"game": str(other)}), encoding="utf-8")
        ctlconfig.GAME_FILE = cfg
        self.assertEqual(civ2ctl.game_root(), chosen)
        del os.environ["CIV2AGENT_GAME"]
        self.assertEqual(civ2ctl.game_root(), other)
        dotenv = Path(self.tmp.name) / ".env"
        dotenv.write_text(f"CIV2AGENT_GAME={chosen}\n", encoding="utf-8")
        self.assertEqual(civ2ctl.load_dotenv(dotenv), ["CIV2AGENT_GAME"])
        self.assertEqual(civ2ctl.game_root(), chosen)
        self.assertEqual(civ2ctl.load_dotenv(dotenv), [])
        os.environ["CIV2AGENT_GAME"] = str(other)
        self.assertEqual(civ2ctl.game_root(), other)
        del os.environ["CIV2AGENT_GAME"]
        cfg.write_text(json.dumps({"game": "missing"}), encoding="utf-8")
        with self.assertRaises(civ2ctl.GamePathError) as caught:
            civ2ctl.game_root()
        self.assertIn("civ2.exe", str(caught.exception))

    def test_without_a_setting_the_parent_is_used_only_when_it_has_the_game(self):
        parent = civ2ctl.AGENT_ROOT.parent
        if (parent / "civ2.exe").is_file():
            self.assertEqual(civ2ctl.game_root(), parent.resolve())
        else:
            with self.assertRaises(civ2ctl.GamePathError) as caught:
                civ2ctl.game_root()
            self.assertIn("game.json", str(caught.exception))
            self.assertIn(".env", str(caught.exception))

    def test_config_reports_the_install_and_the_games_directory(self):
        chosen = self.install("chosen")
        os.environ["CIV2AGENT_GAME"] = str(chosen)
        req, response = civ2ctl.local_config(None, 10)
        self.assertEqual(req, {"op": "config"})
        self.assertEqual(response["game"], str(chosen))
        self.assertTrue(response["ok"])
        self.assertTrue(response["games_dir"])


class Lease(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_dir = os.environ.get("CIV2AGENT_GAMES_DIR")
        self.old_lease = os.environ.get("CIV2AGENT_LEASE")
        os.environ["CIV2AGENT_GAMES_DIR"] = self.tmp.name
        os.environ.pop("CIV2AGENT_LEASE", None)

    def tearDown(self):
        if self.old_dir is None:
            os.environ.pop("CIV2AGENT_GAMES_DIR", None)
        else:
            os.environ["CIV2AGENT_GAMES_DIR"] = self.old_dir
        if self.old_lease is None:
            os.environ.pop("CIV2AGENT_LEASE", None)
        else:
            os.environ["CIV2AGENT_LEASE"] = self.old_lease
        self.tmp.cleanup()

    def test_setup_cannot_write_before_the_new_dll_confirms_the_lease(self):
        with mock.patch.dict(os.environ, CIV2_REQUEST_ID="session-1", CIV2AGENT_LEASE="held"):
            for op in ("skip_intro", "act", "end_turn"):
                with mock.patch.object(ctlpipe, "exchange", return_value={"ok": False}) as pipe:
                    self.assertFalse(ctlpipe.transact({"op": op})["dispatched"])
                    pipe.assert_called_once_with({"op": "lease", "action": "hold", "lease": "held"}, 10.0)
                with mock.patch.object(ctlpipe, "exchange", return_value={"ok": True}) as pipe:
                    self.assertTrue(ctlpipe.transact({"op": op})["ok"])
                    self.assertEqual([c.args[0]["op"] for c in pipe.call_args_list], ["lease", op])

    def test_the_lease_is_sent_on_the_pipe_and_a_lease_file_does_not_block(self):
        self.assertEqual(civ2ctl.with_lease({"op": "hello"}), {"op": "hello"})
        os.environ["CIV2AGENT_LEASE"] = "held"
        self.assertEqual(civ2ctl.with_lease({"op": "act", "name": "move"}),
                         {"op": "act", "name": "move", "lease": "held"})
        self.assertEqual(civ2ctl.with_lease({"op": "act", "lease": "other"}),
                         {"op": "act", "lease": "other"})
        Path(self.tmp.name, ".lease").write_text(
            json.dumps({"pid": os.getpid(), "lease": "held", "client": "甲"}), encoding="utf-8")
        code, out = run_cli(["status", "--timeout", "0.2"])
        self.assertEqual(out[0]["error"], "not_connected")
        self.assertEqual(code, 3)


class DotEnv(unittest.TestCase):
    CASES = json.loads((Path(__file__).resolve().parent / "fixtures" / "dotenv_cases.json").read_text(encoding="utf-8"))

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.keys = self.CASES["keys"]
        self.saved = {key: os.environ.get(key) for key in self.keys}
        for key in self.keys:
            os.environ.pop(key, None)
        for key, value in self.CASES["preset"].items():
            os.environ[key] = value

    def tearDown(self):
        for key, value in self.saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tmp.cleanup()

    def test_quotes_comments_and_existing_values(self):
        file = Path(self.tmp.name) / ".env"
        file.write_text("\n".join(self.CASES["lines"]), encoding="utf-8")
        self.assertEqual(civ2ctl.load_dotenv(file), self.CASES["applied"])
        for key, value in self.CASES["values"].items():
            self.assertEqual(os.environ[key], value)
        for key in self.CASES["absent"]:
            self.assertNotIn(key, os.environ)
        self.assertEqual(civ2ctl.load_dotenv(file), [])
        self.assertEqual(civ2ctl.load_dotenv(Path(self.tmp.name) / "missing"), [])


if __name__ == "__main__":
    unittest.main()
