#!/usr/bin/env python3
"""Offline tests for cli/civ2session.py: run without the game.

python -m unittest discover -s civ2agent/tests -p "test_*.py"
"""

import contextlib
import gzip
import hashlib
import importlib.util
import io
import json
import os
import struct
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

CLI = Path(__file__).resolve().parents[1] / "cli" / "civ2session.py"
spec = importlib.util.spec_from_file_location("civ2session", CLI)
session = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session)
import civ2lib.config as matchconfig
import civ2lib.dialogs as matchdialogs
import civ2lib.pipe as matchpipe
import civ2lib.registry as matchregistry
import civ2lib.saves as matchsaves
import civ2lib.screen as matchscreen


def dialog(title, rows=(), buttons=("确定",), default=0, edits=None, via="game"):
    """A dialog as the DLL reports it: rows with ids, then buttons."""
    options = [{"index": i, "text": t, "id": 10 + i} for i, t in enumerate(rows)]
    options += [{"index": len(rows) + i, "text": t} for i, t in enumerate(buttons)]
    out = {"title": title, "text": "", "kind": "list" if rows else "controls", "via": via, "options": options}
    if rows:
        out["default"] = default
    if edits is not None:
        out["edits"] = [{"index": i, "text": t} for i, t in enumerate(edits)]
    return out


def run(argv):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = session.main(argv)
    return code, json.loads(out.getvalue().splitlines()[0])


def native(turn):
    data = bytearray(20000)
    data[:12] = b"CIVILIZE\x00\x1a\x2c\x00"
    struct.pack_into("<H", data, 28, turn)
    struct.pack_into("<HHH", data, 13702, 20, 10, 100)
    return bytes(data)


def recording_board(turn):
    return dict(
        ok=True, in_game=True, turn=turn, year=turn * 10 - 4000, human=1, difficulty=5,
        game_pid=4242, human_turn=True, desktop_paused=False, background=True,
        active_unit=-1, move_unit=3, dialog=None, dialog_id=None, city_window=None, tax_window=None, notice=None,
        cities=[], units=[], foreign_units=[], foreign_cities=[], diplomacy=[], tiles=[dict(x=0, y=0, t=1, f=0)],
        civ=dict(name="罗马人", leader="凯撒", title="国王", gold=10, tax_rate=4, science_rate=6, lux_rate=0,
                 government=1, research=0, research_name="字母", beakers=0, research_cost=10, future_techs=0, techs=[]),
    )


class ProcessSnapshot(unittest.TestCase):
    def test_process_context_cannot_replace_another_bound_process(self):
        with mock.patch.dict(os.environ, CIV2_EXPECTED_PID="4242"), mock.patch("builtins.open") as connect:
            reply = matchpipe.transact({"op": "act", "expected_pid": 42})
            self.assertEqual(reply["error"], "wrong_game")
            connect.assert_not_called()

    def test_only_confirmed_absence_counts_as_exit(self):
        tasklist = '"tasklist.exe","840","Console","1","8,580 K"\r\n'
        game = '"CIV2.EXE","4242","Console","1","13,204 K"\r\n'
        launch = '"civ2agent-launch.exe","220","Console","1","4,100 K"\r\n'
        for text, code, expected in [
            (tasklist, 0, False), (tasklist + game, 0, True), (tasklist + game + game, 0, None),
            (tasklist + launch, 0, None), (tasklist, 1, None), ("", 0, None), ("ERROR", 0, None),
            (tasklist + '"civ2.exe","bad pid"', 0, None), (game, 0, None),
        ]:
            proc = mock.Mock(stdout=text, stderr="", returncode=code)
            with self.subTest(text=text, code=code), mock.patch.object(matchdialogs.subprocess, "run", return_value=proc):
                self.assertIs(matchdialogs.game_running(), expected)
        with mock.patch.object(matchdialogs.subprocess, "run", side_effect=OSError()):
            self.assertIsNone(matchdialogs.game_running())


class ReturnToMenu(unittest.TestCase):
    def test_setup_cancels_instead_of_confirming_first_button(self):
        setup = dialog("选择性别", ("男性", "女性"), ("确定", "取消"))
        menu = dialog("主菜单", ("开始新游戏",))
        with mock.patch.object(matchdialogs, "current_dialog", side_effect=[setup, menu]), \
                mock.patch.object(matchdialogs, "choose", return_value={"ok": True, "changed": True}) as choose:
            self.assertEqual(matchdialogs.to_main_menu(), menu)
            choose.assert_called_once_with({"op": "act", "name": "respond", "option": 3})

    def test_stuck_dialog_is_not_clicked_repeatedly(self):
        for result in ({"ok": False}, {"ok": True, "changed": False}):
            with mock.patch.object(matchdialogs, "current_dialog", side_effect=[dialog("提示")]), \
                    mock.patch.object(matchdialogs, "choose", return_value=result) as choose:
                self.assertIsNone(matchdialogs.to_main_menu())
                choose.assert_called_once()


class Spec(unittest.TestCase):
    def test_good_specs_pass(self):
        session.check_spec({})
        session.check_spec({"map_size": "small", "difficulty": "king", "civs": 5, "barbarians": "random",
                            "rules": "standard", "gender": "female", "tribe": "罗马", "leader": "测试员"})
        session.check_spec({"start": "custom", "map_size": {"width": 60, "height": 80},
                            "world": {"land": "large", "age": "random"}})

    def test_bad_specs_are_usage_errors(self):
        for bad in ([], {"colour": "red"}, {"difficulty": "hard"}, {"civs": 8}, {"world": {"land": "small"}},
                    {"start": "scenario"}, {"start": "custom", "world": {"sea": 1}}, {"map_size": {"width": 60}},
                    {"tribe": 3}):
            with self.subTest(spec=bad):
                with self.assertRaises(session.SessionError) as caught:
                    session.check_spec(bad)
                self.assertEqual(caught.exception.response["error"], "usage")


class StartDialogs(unittest.TestCase):
    def choose(self, d, spec):
        req, chosen = session.pick(d, spec)
        return (d["options"][req["option"]]["text"] if req else None), req, chosen

    def test_main_menu(self):
        menu = dialog("文明 II 多人游戏黄金版", ["开始新游戏", "开始预先做好的世界", "自定世界", "读取进度 "], buttons=())
        self.assertEqual(self.choose(menu, {})[0], "开始新游戏")
        self.assertEqual(self.choose(menu, {"start": "custom"})[0], "自定世界")

    def test_rows_by_spec_or_default(self):
        size = dialog("世界大小", ["小(40x50格, 闪电战)", "中(50x80格)", "大(75x120格, 持久战)"], ["自定", "确定"], default=1)
        self.assertEqual(self.choose(size, {"map_size": "large"})[0], "大(75x120格, 持久战)")
        self.assertEqual(self.choose(size, {})[0], "中(50x80格)")
        self.assertEqual(self.choose(size, {"map_size": {"width": 60, "height": 80}})[0], "自定")
        hard = dialog("游戏难度", ["酋长(最容易)", "军阀", "王子", "国王", "皇帝", "神级(最困难)"], ())
        self.assertEqual(self.choose(hard, {"difficulty": "deity"})[0], "神级(最困难)")
        rivals = dialog("竞争程度", ["七个文明", "六个文明", "五个文明", "四个文明", "三个文明"], ["随机决定", "确定"])
        self.assertEqual(self.choose(rivals, {"civs": 4})[0], "四个文明")
        self.assertEqual(self.choose(rivals, {"civs": "random"})[0], "随机决定")

    def test_custom_size_types_both_boxes(self):
        size = dialog("地图尺寸", (), ["确定", "取消"], edits=["50", "80"])
        text, req, chosen = self.choose(size, {"map_size": {"width": 60, "height": 90}})
        self.assertEqual((text, req["edits"], chosen), ("确定", ["60", "90"], "60x90"))

    def test_tribe_and_leader(self):
        tribes = dialog("选择您的种族", ["罗马人", "巴比伦人", "德国人", "埃及人"], ["自定", "确定"])
        self.assertEqual(self.choose(tribes, {"tribe": "罗马"})[0], "罗马人")
        self.assertEqual(self.choose(tribes, {"tribe": "埃及人"})[0], "埃及人")
        req, reason = session.pick(tribes, {"tribe": "火星"})
        self.assertIsNone(req)
        self.assertIn("巴比伦人", reason)
        name = dialog("请输入您的姓名:", (), ["确定", "取消"], edits=["尤利乌斯·恺撒"])
        self.assertEqual(self.choose(name, {"leader": "测试员"})[1]["edits"], ["测试员"])
        self.assertNotIn("edits", self.choose(name, {})[1])

    def test_unknown_choices_go_to_the_agent_and_messages_get_ok(self):
        req, reason = session.pick(dialog("选择第1个对手", ["随机设定", "罗马人"], ()), {})
        self.assertIsNone(req)
        self.assertIn("选择第1个对手", reason)
        self.assertEqual(self.choose(dialog("警告！", (), ["确定"]), {})[0], "确定")

    def test_legacy_capture_without_internal_ids_is_for_analysis_only(self):
        tribes = dialog("选择您的种族", ["罗马人", "埃及人"], ["自定", "确定"], via="mouse")
        for option in tribes["options"]:
            option.pop("id", None)
        self.assertEqual(self.choose(tribes, {"tribe": "埃及"})[0], "埃及人")
        # Native rows must have ids. Do not guess a target by treating all
        # unfamiliar buttons as rows. Legacy writes are tested in test_receipts.
        tribes["via"] = "game"
        self.assertIsNone(session.pick(tribes, {"tribe": "埃及"})[0])


class Files(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.game = root / "game"
        self.game.mkdir()
        (self.game / "civ2.exe").write_bytes(b"")
        self.dir = root / "games" / "g1"
        (self.dir / "saves").mkdir(parents=True)
        self.old_game = os.environ.get("CIV2AGENT_GAME")
        os.environ["CIV2AGENT_GAME"] = str(self.game)
        os.environ["CIV2AGENT_GAMES_DIR"] = str(root / "games")

    def tearDown(self):
        if self.old_game is None:
            os.environ.pop("CIV2AGENT_GAME", None)
        else:
            os.environ["CIV2AGENT_GAME"] = self.old_game
        del os.environ["CIV2AGENT_GAMES_DIR"]
        self.tmp.cleanup()

    def test_visible_turn_maps_are_write_once_without_lease(self):
        tiles = [{"x": 4, "y": 2, "t": 130, "f": 16}]
        for turn in (1, 2, 9, 10, 100):
            state = {"turn": turn, "cities": [{"name": "罗马"}], "tiles": tiles, "lease": {"id": "private"}}
            matchsaves.save_snapshot(self.dir, state)
            matchsaves.save_snapshot(self.dir, {"turn": turn, "tiles": []})
            self.assertIn("lease", state)
            file = self.dir / "snapshots" / f"T{turn:04d}.json"
            if turn in (2, 9):
                self.assertFalse(file.exists())
                raw = gzip.decompress(file.with_suffix(".json.gz").read_bytes())
            else:
                raw = file.read_bytes()
            self.assertEqual(json.loads(raw), {"turn": turn, "tiles": tiles, "cities": [{"name": "罗马"}]})
        self.assertEqual(len(list((self.dir / "snapshots").iterdir())), 5)

    def test_resume_prefers_recorded_save_over_extraction_time(self):
        latest = self.dir / "saves" / "T0020.SAV"
        latest.write_bytes(native(20))
        os.utime(latest, (1000000000, 1000000000))
        (latest.parent / "T0001.SAV").touch()
        (self.dir / "session.json").write_text(json.dumps({"latest_save": latest.name}))
        with mock.patch.object(session, "load_game", return_value={"ok": True, "file": str(latest)}) as loader:
            session.load_latest(self.dir)
        loader.assert_called_once_with(latest)

    @unittest.skipUnless(os.name == "nt", "mbcs uses the Windows system code page")
    def test_autosave_prefix_is_two_bytes(self):
        self.assertEqual(session.autosave_prefix("Hegemon"), "He")
        self.assertEqual(session.autosave_prefix(None), "")
        # The game keeps the first two bytes of the system code page. GBK holds
        # the character; a page that cannot encode it replaces those bytes.
        prefix = session.autosave_prefix("尤利乌斯·恺撒")
        if "尤".encode("mbcs", errors="replace") == "尤".encode("gbk"):
            self.assertEqual(prefix, "尤")
        else:
            self.assertEqual(len(prefix.encode("mbcs", errors="replace")), 2)

    def test_backup_then_reconcile_puts_the_user_files_back(self):
        (self.game / "CIV2.DAT").write_bytes(b"prefs")
        (self.game / "尤_自动.SAV").write_bytes(b"user save")
        record = {"prefix": "测", "id": self.dir.name, "instance_id": "a"*32}
        files = session.backup(self.dir, record)
        self.assertEqual(files, ["CIV2.DAT", "尤_自动.SAV"])
        (self.game / "尤_自动.SAV").write_bytes(b"agent turn 1")  # the same prefix, overwritten
        (self.game / "CIV2.DAT").write_bytes(b"agent prefs")
        (self.game / "测_自动.SAV").write_bytes(b"agent autosave")
        (self.game / "其它.SAV").write_bytes(b"someone else")
        result = session.reconcile(self.dir, record, restore_dat=False)
        self.assertEqual((self.game / "尤_自动.SAV").read_bytes(), b"user save")
        self.assertEqual((self.dir / "saves" / "root-尤_自动.SAV").read_bytes(), b"agent turn 1")
        self.assertEqual((self.dir / "saves" / "测_自动.SAV").read_bytes(), b"agent autosave")
        self.assertFalse((self.game / "测_自动.SAV").exists())
        self.assertEqual((self.game / "CIV2.DAT").read_bytes(), b"agent prefs")
        self.assertEqual(result, {"restored": ["尤_自动.SAV"], "moved": ["测_自动.SAV"], "left": ["其它.SAV"],
                                 "verified": False, "checked": 1, "total": 2})
        session.reconcile(self.dir, record, restore_dat=True)
        self.assertEqual((self.game / "CIV2.DAT").read_bytes(), b"prefs")

    def test_prune_keeps_recent_and_every_tenth(self):
        names = [f"T{t:04d}.SAV" for t in range(1, 26)]
        for name in names + ["start.SAV"]:
            (self.dir / "saves" / name).write_bytes(b"x")
        state = {"saves": names + ["start.SAV"]}
        removed = session.prune(self.dir, state)
        kept = {f"T{t:04d}.SAV" for t in (10, *range(16, 26))} | {"start.SAV"}
        self.assertEqual(set(state["saves"]), kept)
        self.assertEqual(len(removed), 25 - 11)
        self.assertTrue((self.dir / "saves" / "start.SAV").exists())
        self.assertFalse((self.dir / "saves" / "T0001.SAV").exists())


class Lifecycle(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["CIV2AGENT_GAMES_DIR"] = self.tmp.name
        self.pipe = matchpipe.PIPE
        matchpipe.PIPE = r"\\.\pipe\civ2agent-test-absent"  # a running game must not leak into these tests
        self.guides = tempfile.TemporaryDirectory()
        guides = Path(self.guides.name)
        (guides / "jin-yuan.md").write_text("# 文明Ⅱ\n\n第六篇 无法无天\n", encoding="utf-8")
        (guides / "registry.json").write_text(json.dumps({
            "jin-yuan": {"title": "金元帝国", "file": "jin-yuan.md"},
            "not-here": {"title": "没有文件", "file": "not-here.md"},
        }, ensure_ascii=False), encoding="utf-8")
        self.registry = mock.patch.object(matchregistry, "GUIDE_REGISTRY", guides / "registry.json")
        self.registry.start()

    def tearDown(self):
        self.registry.stop()
        self.guides.cleanup()
        matchpipe.PIPE = self.pipe
        del os.environ["CIV2AGENT_GAMES_DIR"]
        self.tmp.cleanup()

    def test_new_with_a_request_waits_for_the_spec(self):
        code, out = run(["new", "--request", "用罗马人玩国王难度", "--id", "Romans King"])
        self.assertEqual((code, out["status"]), (0, "setup"))
        folder = Path(out["dir"])
        self.assertEqual(session.load(folder)["turn_records"], 1)
        self.assertTrue(folder.name.endswith("-romans-king"))
        self.assertIn("用罗马人玩国王难度", (folder / "brief.md").read_text(encoding="utf-8"))
        self.assertTrue((folder / "agent" / "notes.md").exists())
        self.assertIsNone(matchconfig.active_session())
        code, out = run(["context", str(folder), "--goal", "写 spec.json 并开局"])
        self.assertEqual(code, 0)
        context = (folder / "agent" / "context.md").read_text(encoding="utf-8")
        self.assertIn("写 spec.json 并开局", context)
        self.assertIn("存档时的局面", context)
        self.assertTrue((folder / "agent" / "playbook.md").exists())
        code, out = run(["record-run", str(folder), json.dumps({"segment": 1, "status": "completed"})])
        self.assertEqual((code, out["segments"]), (0, 1))
        self.assertEqual(json.loads((folder / "session.json").read_text(encoding="utf-8"))["segments"], 1)

    def test_errors_are_json_lines(self):
        for argv, error in ((["new"], "usage"), (["new", "--spec", '{"difficulty": "hard"}'], "usage"),
                            (["checkpoint"], "illegal"), (["close"], "illegal"), (["resume", self.tmp.name], "usage"),
                            (["bogus"], "usage")):
            with self.subTest(argv=argv):
                code, out = run(argv)
                self.assertEqual(out["error"], error)
                self.assertEqual(code, 2 if error == "usage" else 1)

    def test_the_lock_is_exclusive_and_a_missing_directory_is_stale(self):
        games = Path(self.tmp.name)
        first = games / "one"
        second = games / "two"
        first.mkdir()
        second.mkdir()
        initial = {"id": "one"}
        session.take_lock(first, initial)
        self.assertEqual(matchconfig.active_session()["id"], "one")
        session.take_lock(first, initial)
        with self.assertRaises(session.SessionError) as caught:
            session.take_lock(second, {"id": "two"})
        self.assertEqual(caught.exception.response["error"], "illegal")
        (games / ".active").write_text(json.dumps({"id": "old", "dir": str(games / "missing")}), encoding="utf-8")
        with self.assertRaises(session.SessionError):
            session.take_lock(second, {"id": "two"})
        self.assertEqual(matchconfig.active_session()["id"], "old")
        (games / ".active").unlink()
        barrier = threading.Barrier(2)
        won = []
        failed = []

        def grab(folder, sid):
            barrier.wait()
            try:
                session.take_lock(folder, {"id": sid})
                won.append(sid)
            except session.SessionError as exc:
                failed.append(exc.response["error"])

        threads = [threading.Thread(target=grab, args=(folder, sid))
                   for folder, sid in ((first, "one"), (second, "two"))]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(len(won), 1, (won, failed))
        self.assertEqual(len(failed), 1, (won, failed))
        self.assertEqual(matchconfig.active_session()["id"], won[0])

    def test_a_second_game_waits_for_the_first(self):
        Path(self.tmp.name, ".active").write_text(json.dumps({"id": "x", "dir": self.tmp.name}), encoding="utf-8")
        code, out = run(["new", "--request", "再来一局"])
        self.assertEqual((code, out["error"]), (1, "illegal"))
        self.assertNotIn("active", out)
        code, out = run(["list"])
        self.assertEqual((code, out["games"]), (0, []))

    def test_new_reports_the_locked_directory_after_a_setup_failure(self):
        with mock.patch.object(session, "transact", return_value={"ok": False, "error": "not_connected"}), \
                mock.patch.object(session, "game_running", return_value=False), \
                mock.patch.object(session, "backup", return_value=[]), \
                mock.patch.object(session, "ensure_menu", side_effect=session.SessionError("modal_open", "请应答")):
            code, out = run(["new", "--spec", "{}"])
        self.assertEqual((code, out["error"], out["status"]), (1, "modal_open", "failed"))
        self.assertTrue(out["active"])
        self.assertEqual(Path(out["dir"]).resolve(), Path(matchconfig.active_session()["dir"]))

    def test_context_without_a_game_uses_the_saved_turn(self):
        code, out = run(["new", "--request", "从存档看局面", "--id", "saved screen"])
        folder = Path(out["dir"])
        line = {"turn": 4, "year": -3920, "gold": 40, "tax": 6, "science": 4, "lux": 0,
                "government": 2, "research": "字母", "techs": 3, "units": 2,
                "cities": [{"name": "罗马", "size": 2, "building": "民兵"}],
                "foreign_cities": 1,
                "diplomacy": [{"civ": 5, "name": "美国人", "status": "peace", "embassy": False}]}
        (folder / "turns.jsonl").write_text(json.dumps(line, ensure_ascii=False) + "\n", encoding="utf-8")
        original = matchscreen.call
        matchscreen.call = lambda payload, connect_s=10.0: {"ok": False, "error": "not_connected", "reason": "没开"}
        try:
            code, out = run(["context", str(folder), "--goal", "从存档看"])
        finally:
            matchscreen.call = original
        self.assertEqual(code, 0)
        text = (folder / "agent" / "context.md").read_text(encoding="utf-8")
        self.assertIn("从存档看", text)
        self.assertIn("存档时的局面", text)
        self.assertIn("罗马", text)
        self.assertIn("民兵", text)
        self.assertIn("60%", text)
        self.assertIn("美国人 和平 无使馆", text)
        self.assertIn("存档行里没有", text)

    def test_context_uses_the_live_screen_without_the_map(self):
        code, out = run(["new", "--request", "看当前画面", "--id", "live screen"])
        folder = Path(out["dir"])
        live = {
            "ok": True, "in_game": True, "turn": 12, "year": 100, "active_unit": 3, "move_unit": 3,
            "civ": {"name": "罗马人", "leader": "测试员", "title": "大帝", "government": 2, "gold": 80,
                    "tax_rate": 5, "science_rate": 5, "lux_rate": 0, "research_name": "货币",
                    "beakers": 10, "research_cost": 40, "techs": [1, 2]},
            "cities": [{"name": "罗马", "size": 3, "food": 17, "shields": 9, "building_name": "战士"}],
            "units": [{"index": 3, "name": "战士", "x": 10, "y": 12, "moves_left": 3, "orders": 2}],
            "foreign_units": [{"civ": 5, "name": "弓箭手", "x": 20, "y": 14}],
            "foreign_cities": [{"owner": 5, "name": "华盛顿", "x": 16, "y": 4, "size": 2}],
            "diplomacy": [{"civ": 5, "name": "美国人", "status": "peace", "embassy": True}],
            "dialog": {"title": "研究", "text": "选一项", "options": [{"text": "货币"}]},
            "city_window": None, "tax_window": None, "notice": None,
            "tiles": [{"x": 0, "y": 0, "t": 1, "f": 0}],
        }

        def fake(payload, connect_s=10.0):
            if payload.get("op") == "hello":
                return {"ok": True, "in_game": True}
            if payload.get("op") == "snapshot":
                return live
            return {"ok": False, "error": "not_connected"}

        original = matchscreen.call
        matchscreen.call = fake
        try:
            code, out = run(["context", str(folder), "--goal", "接着玩"])
        finally:
            matchscreen.call = original
        self.assertEqual(code, 0)
        text = (folder / "agent" / "context.md").read_text(encoding="utf-8")
        self.assertIn("接着玩", text)
        self.assertIn("| 罗马 | 3 | 17 | 9 | 战士 |", text)
        self.assertIn("| 选中 战士 | 10,12 | 1 | 已设防 |", text)
        self.assertIn("10 / 40", text)
        self.assertNotIn("存档时的局面", text)
        self.assertNotIn("tiles", text)

    def test_context_without_a_guide_leaves_strategy_alone(self):
        code, out = run(["new", "--request", "不看攻略", "--id", "no guide"])
        self.assertEqual(code, 0)
        folder = Path(out["dir"])
        strategy = folder / "agent" / "strategy.md"
        strategy.write_text("上次的打法\n", encoding="utf-8")
        (folder / "agent" / "guide.md").write_text("旧攻略\n", encoding="utf-8")
        code, out = run(["context", str(folder), "--goal", "接着玩"])
        self.assertEqual(code, 0)
        self.assertFalse((folder / "agent" / "guide.md").exists())
        self.assertEqual(strategy.read_text(encoding="utf-8"), "上次的打法\n")
        rules = (folder / "agent" / "rule.md").read_text(encoding="utf-8")
        self.assertIn("先看局面再下令", rules)
        (folder / "agent" / "rule.md").write_text("改过\n", encoding="utf-8")
        code, out = run(["context", str(folder), "--goal", "再来"])
        self.assertEqual(code, 0)
        self.assertEqual((folder / "agent" / "rule.md").read_text(encoding="utf-8"), "改过\n")
        self.assertIsNone(json.loads((folder / "session.json").read_text(encoding="utf-8")).get("guide"))

    def test_context_copies_the_whole_guide_and_does_not_write_strategy(self):
        code, out = run(["new", "--request", "按金元帝国", "--id", "jin yuan", "--guide", "jin-yuan"])
        self.assertEqual((code, out["status"]), (0, "setup"))
        folder = Path(out["dir"])
        saved = json.loads((folder / "session.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["guide"], "jin-yuan")
        self.assertIn("攻略：金元帝国", (folder / "brief.md").read_text(encoding="utf-8"))
        code, out = run(["context", str(folder), "--goal", "接着玩"])
        self.assertEqual(code, 0)
        guide = (folder / "agent" / "guide.md").read_text(encoding="utf-8")
        self.assertIn("# 文明Ⅱ", guide)
        self.assertIn("第六篇 无法无天", guide)
        self.assertFalse((folder / "agent" / "strategy.md").exists())
        self.assertIn("strategy.md", (folder / "agent" / "playbook.md").read_text(encoding="utf-8"))

    def test_unknown_guide_is_refused_before_a_folder(self):
        code, out = run(["new", "--request", "没有的攻略", "--guide", "no-such"])
        self.assertEqual((code, out["error"]), (2, "usage"))
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])
        code, out = run(["new", "--request", "先建一局", "--id", "refuse guide"])
        folder = Path(out["dir"])
        code, out = run(["resume", str(folder), "--guide", "no-such"])
        self.assertEqual((code, out["error"]), (2, "usage"))
        self.assertIn("jin-yuan", out["reason"])
        self.assertIsNone(json.loads((folder / "session.json").read_text(encoding="utf-8")).get("guide"))

    def test_guides_are_the_registry_and_only_those_files(self):
        code, out = run(["guides"])
        self.assertEqual(code, 0)
        self.assertEqual([item["name"] for item in out["guides"]], ["jin-yuan"])
        self.assertTrue(matchregistry.GUIDE_EXAMPLE.is_file())
        regdir = Path(self.tmp.name) / "guides"
        regdir.mkdir()
        (regdir / "one.md").write_text("一份全文\n", encoding="utf-8")
        reg = regdir / "registry.json"
        reg.write_text(json.dumps({"one": {"title": "一份", "file": "one.md"}}, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(session.chosen_guide("one", reg), "one")
        with self.assertRaises(session.SessionError) as caught:
            session.chosen_guide("jin-yuan", reg)
        self.assertIn("one", caught.exception.response["reason"])
        (regdir / "outside.json").write_text(json.dumps({"evil": {"title": "外", "file": "../rule.md"}}), encoding="utf-8")
        with self.assertRaises(session.SessionError) as caught:
            session.load_guides(regdir / "outside.json")
        self.assertIn("同一目录", caught.exception.response["reason"])

    def test_replacing_a_rule_keeps_the_previous_text_in_the_game(self):
        code, out = run(["new", "--request", "看法则", "--id", "rule versions", "--rule", "none"])
        self.assertEqual(code, 0)
        folder = Path(out["dir"])
        self.assertFalse((folder / "agent" / "rule.md").exists())
        first = folder / "first.md"
        first.write_text("第一版法则\n", encoding="utf-8")
        code, out = run(["rule", str(folder), "--file", str(first)])
        self.assertEqual(code, 0)
        self.assertTrue(out["changed"])
        self.assertIsNone(out["archived"])
        # Preserve the exact bytes supplied by another editor, including CRLF.
        raw = "第一版法则\r\n".encode("utf-8")
        (folder / "agent" / "rule.md").write_bytes(raw)
        code, out = run(["rule", str(folder)])
        self.assertEqual(out["text"], "第一版法则\n")
        self.assertEqual(out["hash"], hashlib.sha256(raw).hexdigest())
        second = folder / "second.md"
        second.write_text("第二版法则\n", encoding="utf-8")
        code, out = run(["rule", str(folder), "--file", str(second)])
        self.assertEqual(out["archived"]["file"], "v0001.md")
        archived = folder / "agent" / "rules" / "v0001.md"
        self.assertEqual(archived.read_bytes(), raw)
        self.assertEqual(out["archived"]["hash"], hashlib.sha256(archived.read_bytes()).hexdigest())
        self.assertEqual((folder / "agent" / "rules" / "v0001.md").read_text(encoding="utf-8"), "第一版法则\n")
        self.assertEqual((folder / "agent" / "rule.md").read_text(encoding="utf-8"), "第二版法则\n")
        code, out = run(["rule", str(folder), "--version", "1"])
        self.assertEqual(out["text"], "第一版法则\n")
        code, out = run(["context", str(folder), "--goal", "接着"])
        self.assertEqual((folder / "agent" / "rule.md").read_text(encoding="utf-8"), "第二版法则\n")
        code, out = run(["rule", str(folder), "--use", "basic"])
        self.assertIn("先看局面再下令", out["text"])
        self.assertEqual((folder / "agent" / "rules" / "v0002.md").read_text(encoding="utf-8"), "第二版法则\n")

    def test_checkpoint_archives_the_strategy_once_per_turn(self):
        folder = Path(self.tmp.name) / "archive"
        (folder / "agent").mkdir(parents=True)
        text = "# 第 12 回合\n\n造战士。\n"
        (folder / "agent" / "strategy.md").write_text(text, encoding="utf-8")
        self.assertEqual(session.archive_strategy(folder), "T0012.md")
        saved = folder / "agent" / "strategy" / "T0012.md"
        self.assertEqual(saved.read_text(encoding="utf-8"), text)
        (folder / "agent" / "strategy.md").write_text("# 第 12 回合\n\n改成造移民。\n", encoding="utf-8")
        self.assertIsNone(session.archive_strategy(folder))
        self.assertEqual(saved.read_text(encoding="utf-8"), text)
        (folder / "agent" / "strategy.md").write_text("长期目标：到第 60 回合\n", encoding="utf-8")
        self.assertIsNone(session.archive_strategy(folder))
        (folder / "agent" / "strategy.md").write_text("# T24 · 计划\n到第 60 回合", encoding="utf-8")
        self.assertEqual(session.archive_strategy(folder), "T0024.md")
        (folder / "agent" / "strategy.md").write_text("没有回合号\n", encoding="utf-8")
        self.assertIsNone(session.archive_strategy(folder))


class MatchIdentity(unittest.TestCase):
    """checkpoint keeps only this match, and notices when its own game left it."""

    IDENTITY = {"civ": "罗马人", "leader": "凯撒", "title": "独裁官", "human": 1, "difficulty": 5}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["CIV2AGENT_GAMES_DIR"] = self.tmp.name
        self.folder = Path(self.tmp.name) / "match"
        (self.folder / "saves").mkdir(parents=True)
        (self.folder / "agent").mkdir()
        (self.folder / "brief.md").write_text("# 罗马\n", encoding="utf-8")
        record = {"id": "match", "title": "罗马", "status": "active", "identity": dict(self.IDENTITY),
                  "redirected": True, "saves": [], "turn": 222, "year": 1792, "game_pid": 4242,
                  "guide": None, "rule": None, "segments": 3}
        (self.folder / "session.json").write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        self.install = Path(self.tmp.name) / "install"
        self.install.mkdir()
        (self.install / "civ2.exe").touch()
        (self.install / "CIV2.DAT").write_bytes(b"user settings")
        self.env = mock.patch.dict(os.environ, CIV2AGENT_GAME=str(self.install))
        self.env.start()
        session.take_lock(self.folder, record)
        session.backup(self.folder, record)
        session.save(self.folder, record)

    def tearDown(self):
        self.env.stop()
        del os.environ["CIV2AGENT_GAMES_DIR"]
        self.tmp.cleanup()

    def saved(self):
        return json.loads((self.folder / "session.json").read_text(encoding="utf-8"))

    def snapshot(self, turn, **civ):
        who = {"name": "罗马人", "leader": "凯撒", "title": "国王"}
        who.update(civ)
        return {"ok": True, "in_game": True, "turn": turn, "year": 1794, "human": 1, "difficulty": 5,
                "civ": who, "units": [], "cities": []}

    def game(self, hello, snapshot=None, pid=4242):
        def fake(payload, connect_s=10.0):
            reply = hello if payload["op"] == "hello" else snapshot
            return dict(reply, game_pid=pid) if reply else reply

        def save_game(target, overwrite=False):
            target.write_bytes(native(snapshot["turn"]))
            return {"ok": True, "file": str(target), "bytes": target.stat().st_size}

        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(matchsaves, "transact", fake))
        stack.enter_context(mock.patch.object(matchregistry, "transact", fake))
        stack.enter_context(mock.patch.object(session, "transact", fake))
        stack.enter_context(mock.patch.object(matchscreen, "call", fake))
        stack.enter_context(mock.patch.object(matchsaves, "game_pid", lambda: pid))
        stack.enter_context(mock.patch.object(matchsaves, "save_game", save_game))
        return stack

    def test_another_match_in_the_game_is_not_saved(self):
        new_game = self.snapshot(1, leader="尤利乌斯·恺撒")
        new_game["difficulty"] = 0
        with self.game({"ok": True, "in_game": True}, new_game):
            code, out = run(["checkpoint"])
        self.assertEqual((code, out["error"]), (1, "wrong_game"))
        self.assertEqual(out["expected"]["difficulty"], 5)
        self.assertFalse((self.folder / "turns.jsonl").exists())
        self.assertEqual(self.saved()["turn"], 222)

    def test_an_earlier_turn_is_not_saved(self):
        with self.game({"ok": True, "in_game": True}, self.snapshot(1)):
            code, out = run(["checkpoint"])
        self.assertEqual((code, out["error"], out["expected_turn"]), (1, "wrong_game", 222))

    def test_this_match_is_saved_with_its_game_process(self):
        with self.game({"ok": True, "in_game": True}, self.snapshot(223), pid=4242):
            code, out = run(["checkpoint"])
        self.assertEqual((code, out["turn"], out["saved"]), (0, 223, "T0223.SAV"))
        saved = self.saved()
        self.assertEqual((saved["turn"], saved["game_pid"]), (223, 4242))

    def managed(self, **changes):
        record = dict(self.saved(), turn_records=1, turn=None, year=None)
        record.update(changes)
        session.save(self.folder, record)
        return record

    def test_automatic_saves_keep_twelve_turns_without_a_download(self):
        record = self.managed()
        for turn in range(1, 13):
            board = dict(recording_board(turn), lease={"id": "private"})
            sample = dict(board, tiles=[])
            with self.game({"ok": True, "in_game": True}, board):
                receipt = matchsaves.auto_checkpoint(self.folder, record, sample)
                self.assertTrue(receipt["verified"], receipt)
                self.assertEqual(receipt["saved"], f"T{turn:04}.SAV")
                self.assertIsNone(matchsaves.auto_checkpoint(self.folder, record, sample))
            target = self.folder / "snapshots" / f"T{turn:04}.json"
            data = target.read_bytes() if turn in (1, 10) else gzip.decompress(target.with_suffix(".json.gz").read_bytes())
            self.assertEqual(json.loads(data), recording_board(turn))
        self.assertEqual(len(list((self.folder / "saves").glob("T*.SAV"))), 12)
        self.assertEqual(len(list((self.folder / "snapshots").iterdir())), 12)
        self.assertEqual([r["turn"] for r in session.read_jsonl(self.folder / "turns.jsonl")], list(range(1, 13)))
        self.assertEqual(len(self.saved()["save_receipts"]), 12)

    def test_automatic_saves_wait_for_the_player_and_a_complete_board(self):
        record = self.managed()
        board = recording_board(1)
        for changes, err in (
            ({"dialog": {"title": "科技"}}, "modal_open"), ({"city_window": {"city": 2}}, "modal_open"),
            ({"tax_window": {"tax_rate": 5}}, "modal_open"), ({"human_turn": False}, "not_your_turn"),
            ({"desktop_paused": True}, "desktop_paused"), ({"game_pid": 99}, "wrong_game"),
            ({"human_turn": None}, "protocol_mismatch"),
        ):
            with self.subTest(changes=changes), mock.patch.object(matchsaves, "checkpoint") as save:
                receipt = matchsaves.auto_checkpoint(self.folder, record, dict(board, **changes))
                self.assertEqual((receipt["verified"], receipt["pending"], receipt["error"]), (False, True, err))
                save.assert_not_called()
        for changed in (dict(board, turn=2), dict(board, human_turn=False), dict(board, dialog=dialog("科技")),
                        {k: v for k, v in board.items() if k != "tiles"}, dict(board, civ={"name": "罗马人", "leader": "凯撒"})):
            with self.game({"ok": True, "in_game": True}, changed):
                self.assertTrue(matchsaves.auto_checkpoint(self.folder, record, board)["pending"])
        self.assertEqual(list((self.folder / "saves").iterdir()), [])
        with self.game({"ok": True, "in_game": True}, board):
            self.assertTrue(matchsaves.auto_checkpoint(self.folder, record, board)["verified"])

    def test_first_snapshot_uses_the_actual_post_load_ids(self):
        record = self.managed(redirected=False)
        board = recording_board(1)
        board["units"] = [{"id": 1, "index": 3}]

        def reload(file):
            board["units"] = [{"id": 55, "index": 3}]
            return {"ok": True, "file": str(file)}

        with self.game({"ok": True, "in_game": True}, board), mock.patch.object(matchsaves, "load_game", reload):
            receipt = matchsaves.auto_checkpoint(self.folder, record, board)
        self.assertTrue(receipt["verified"], receipt)
        self.assertTrue(receipt["redirected"])
        kept = json.loads((self.folder / "snapshots" / "T0001.json").read_bytes())
        self.assertEqual(kept["units"][0]["id"], 55)

    def test_reloading_a_different_turn_does_not_publish_a_snapshot(self):
        record = self.managed(redirected=False)
        board = recording_board(1)

        def reload(file):
            board["turn"] = 2
            return {"ok": True, "file": str(file)}

        with self.game({"ok": True, "in_game": True}, board), mock.patch.object(matchsaves, "load_game", reload):
            receipt = matchsaves.auto_checkpoint(self.folder, record, board)
        self.assertEqual(receipt["error"], "wrong_game")
        self.assertFalse((self.folder / "saves" / "T0001.SAV").exists())
        self.assertFalse((self.folder / "turns.jsonl").exists())

    def test_attaching_restores_automatic_saves_after_a_required_answer(self):
        record = self.managed()
        with self.game({"ok": True, "in_game": True}, recording_board(1)):
            self.assertTrue(matchsaves.auto_checkpoint(self.folder, record, recording_board(1))["verified"])
        board = recording_board(2)
        board["dialog"] = dialog("研究")
        with self.game({"ok": True, "in_game": True}, board):
            code, result = run(["resume", str(self.folder)])
        self.assertEqual((code, result["turn"], result["checkpoint"]["error"]), (0, 2, "modal_open"))
        self.assertEqual(self.saved()["turn"], 1)
        board["dialog"] = None
        with self.game({"ok": True, "in_game": True}, board):
            code, result = run(["resume", str(self.folder)])
            self.assertEqual((code, result["checkpoint"]["saved"]), (0, "T0002.SAV"))
            self.assertNotIn("checkpoint", run(["resume", str(self.folder)])[1])

    def test_auto_save_failure_never_claims_a_verified_checkpoint(self):
        record = self.managed()
        with self.game({"ok": True, "in_game": True}, recording_board(1)), \
                mock.patch.object(matchsaves, "save_game", side_effect=OSError("disk full")):
            receipt = matchsaves.auto_checkpoint(self.folder, record, recording_board(1))
        self.assertEqual((receipt["pending"], receipt["verified"], receipt["error"]), (True, False, "game_fault"))
        self.assertIsNone(self.saved()["turn"])
        self.assertFalse((self.folder / "turns.jsonl").exists())

    def test_explicit_checkpoint_cannot_recreate_an_earlier_snapshot(self):
        record = self.managed()
        board = recording_board(1)
        with self.game({"ok": True, "in_game": True}, board):
            self.assertTrue(matchsaves.auto_checkpoint(self.folder, record, board)["verified"])
            target = self.folder / "snapshots" / "T0001.json"
            target.unlink()
            board["civ"]["gold"] += 1
            self.assertEqual(run(["checkpoint"])[1]["error"], "game_fault")
            self.assertFalse(target.exists())

    def test_neither_command_log_keeps_lease_metadata(self):
        req = {"lease": "secret", "op": "menu"}
        reply = {"ok": True, "windows": [{"lease": {"client": "private"}}]}
        matchpipe.log_session("dialog", req, reply)
        self.assertIn("lease", req)
        self.assertIn("lease", reply["windows"][0])
        with self.game({"ok": False, "error": "timeout", "lease": {"client": "private"}}):
            self.assertEqual(run(["checkpoint"])[1]["error"], "timeout")
        rows = session.read_jsonl(self.folder / "log.jsonl")
        self.assertEqual(len(rows), 2)
        self.assertNotIn("lease", json.dumps(rows))

    def test_resume_reports_only_failures_after_taking_the_lock_as_active(self):
        with self.game({"ok": True, "in_game": True}), mock.patch.object(session, "same_game", return_value=False):
            code, out = run(["resume", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "illegal"))
        self.assertNotIn("active", out)
        self.assertNotIn("dir", out)
        self.prepare_paused()
        with self.game({"ok": True, "in_game": False}), \
                mock.patch.object(session, "ensure_menu", side_effect=OSError("unavailable")):
            code, out = run(["resume", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "cli_fault"))
        self.assertTrue(out["active"])
        self.assertEqual(Path(out["dir"]), self.folder.resolve())

    def test_resume_preserves_the_saved_turn_if_the_snapshot_cannot_be_trusted(self):
        for state, error in [
            ({"ok": False, "error": "timeout", "reason": "超时"}, "timeout"),
            ({"ok": True, "in_game": False}, "not_in_game"),
            (self.snapshot(None), "game_fault"),
            (self.snapshot(False), "game_fault"),
            (self.snapshot(-1), "game_fault"),
            (self.snapshot("223"), "game_fault"),
            (self.snapshot(221), "wrong_game"),
            (self.snapshot(223, leader="其他领袖"), "wrong_game"),
        ]:
            with self.subTest(state=state), self.game({"ok": True, "in_game": True}, state), \
                    mock.patch.object(session, "same_game", return_value=True):
                code, out = run(["resume", str(self.folder)])
                self.assertNotEqual(code, 0)
                self.assertEqual((out["error"], out["active"]), (error, True))
                self.assertEqual((self.saved()["turn"], self.saved()["year"]), (222, 1792))
        with self.game({"ok": True, "in_game": True}, self.snapshot(223)), \
                mock.patch.object(session, "same_game", return_value=True), mock.patch.object(session, "game_pid", return_value=4242):
            code, out = run(["resume", str(self.folder)])
        self.assertEqual((code, out["turn"], self.saved()["turn"]), (0, 223, 223))

    def prepare_paused(self):
        session.lock_path().unlink()
        (self.folder / "saves/T0222.SAV").write_bytes(native(222))
        session.save(self.folder, dict(self.saved(), status="paused", latest_save="T0222.SAV"))

    def test_resume_does_not_report_ownership_if_the_lock_changes(self):
        self.prepare_paused()
        def changed():
            session.write_json(session.lock_path(), {"dir": self.tmp.name, "id": "other"})
            raise session.SessionError("game_fault", "启动失败")

        with self.game({"ok": True, "in_game": False}), mock.patch.object(session, "ensure_menu", side_effect=changed):
            code, out = run(["resume", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "game_fault"))
        self.assertNotIn("active", out)
        self.assertNotIn("dir", out)

    def test_recovery_distinguishes_process_exit_from_a_broken_pipe(self):
        with self.game({"ok": False, "error": "not_connected"}):
            for running in (True, None):
                with mock.patch.object(session, "game_running", return_value=running):
                    self.assertEqual(run(["status", "--recovery"])[1]["error"], "not_connected")
            with mock.patch.object(session, "game_running", return_value=False):
                code, out = run(["status", "--recovery"])
            self.assertEqual(code, 0)
            self.assertEqual(out["game"], {"running": False, "in_game": False, "process_exited": True})
            self.assertEqual((out["active"], out["session"]["id"]), (True, "match"))
            self.assertEqual(matchconfig.active_session()["id"], "match")
            self.assertEqual(self.saved()["status"], "active")
            self.assertFalse((self.folder / "log.jsonl").exists())
        with self.game({"ok": True, "in_game": True}):
            code, out = run(["status", "--recovery"])
            self.assertEqual((code, out["game"]), (0, {"running": True, "in_game": True, "dialog_open": None}))
            self.assertEqual(set(out["session"]), {"identity", "turn", "id", "game_pid", "instance_id", "status"})

    def test_recovery_never_assumes_an_unlocked_game_is_idle(self):
        session.lock_path().unlink()
        with self.game({"ok": False, "error": "not_connected"}):
            for running in (True, None):
                with mock.patch.object(session, "game_running", return_value=running):
                    self.assertEqual(run(["status", "--recovery"])[1]["error"], "not_connected")
            with mock.patch.object(session, "game_running", return_value=False):
                code, out = run(["status", "--recovery"])
            self.assertEqual((code, out["active"], out["session"], out["game"]["process_exited"]), (0, False, None, True))
        for hello in ({"ok": True, "in_game": False}, {"ok": False, "error": "timeout"}):
            with self.game(hello), mock.patch.object(session, "game_running", return_value=False):
                self.assertEqual(run(["status", "--recovery"])[1]["error"], "not_connected")
        session.lock_path().write_text("{", encoding="utf-8")
        self.assertEqual(run(["status", "--recovery"])[1]["error"], "game_fault")

    def test_recovery_and_close_reject_changed_or_inconsistent_locks(self):
        def replaced():
            session.write_json(session.lock_path(), {"id": "other", "dir": str(self.folder)})
            return False

        with self.game({"ok": False, "error": "not_connected"}), \
                mock.patch.object(session, "game_running", side_effect=replaced):
            self.assertEqual(run(["status", "--recovery"])[1]["error"], "wrong_game")
        with mock.patch.object(session, "reconcile") as restore:
            for command in (["status", "--recovery"], ["close"]):
                self.assertEqual(run(command)[1]["error"], "wrong_game")
            session.lock_path().unlink()
            other = self.saved()
            session.take_lock(self.folder, other)
            session.save(self.folder, dict(other, id="other"))
            for command in (["status", "--recovery"], ["close"]):
                self.assertEqual(run(command)[1]["error"], "wrong_game")
            restore.assert_not_called()
        self.assertFalse((self.folder / "log.jsonl").exists())

    def test_keep_running_never_restores_or_unlocks_an_exited_game(self):
        with mock.patch.object(session, "game_running", return_value=False), \
                mock.patch.object(session, "reconcile") as restore:
            code, out = run(self.expected("close") + ["--keep-running"])
        self.assertEqual((code, out["error"]), (1, "illegal"))
        self.assertFalse(any(out[k] for k in ("saved", "exited", "restored", "unlocked")))
        self.assertEqual(matchconfig.active_session()["id"], "match")
        restore.assert_not_called()

    def test_close_without_expected_dir_keeps_backups_if_exit_is_unverified(self):
        for sequence in ([None], [False, None], [True]):
            with self.game({"ok": False, "error": "not_connected"}), \
                    mock.patch.object(session, "game_running", side_effect=sequence), \
                    mock.patch.object(session, "quit_game") as quit_game, mock.patch.object(session, "reconcile") as restore:
                self.assertEqual(run(["close"])[1]["error"], "game_fault")
                quit_game.assert_not_called()
                restore.assert_not_called()
                self.assertEqual(matchconfig.active_session()["id"], "match")

    def test_close_refuses_another_active_directory_without_touching_it(self):
        with mock.patch.object(session, "game_running") as running, mock.patch.object(session, "reconcile") as restore:
            code, out = run(["close", "--expected-dir", str(self.folder.parent / "other")])
        self.assertEqual((code, out["error"]), (1, "illegal"))
        running.assert_not_called()
        restore.assert_not_called()
        self.assertEqual(matchconfig.active_session()["id"], "match")
        self.assertFalse((self.folder / "log.jsonl").exists())

    def test_close_does_not_remove_a_replaced_lock(self):
        def replace_lock(*args, **kwargs):
            session.write_json(session.lock_path(), {"dir": self.tmp.name, "id": "other"})
            return {"verified": True}

        with self.game({"ok": False, "error": "not_connected"}), \
                mock.patch.object(session, "game_running", return_value=False), \
                mock.patch.object(session, "reconcile", side_effect=replace_lock):
            code, out = run(["close", "--expected-dir", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "wrong_game"))
        self.assertEqual(matchconfig.active_session()["id"], "other")
        self.assertEqual(self.saved()["status"], "active")

    def test_close_keeps_the_game_open_on_a_missed_checkpoint(self):
        with self.game({"ok": True, "in_game": True}, self.snapshot(222)), \
                mock.patch.object(session, "game_running", side_effect=[True, False]), \
                mock.patch.object(session, "same_game", return_value=True), \
                mock.patch.object(session, "after_start"), \
                mock.patch.object(session, "checkpoint", side_effect=session.SessionError("modal_open", "对话框未关")), \
                mock.patch.object(session, "quit_game") as quit_game:
            code, out = run(["close", "--expected-dir", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "modal_open"))
        quit_game.assert_not_called()
        self.assertFalse(any(out[k] for k in ("saved", "exited", "restored", "unlocked")))
        self.assertEqual(matchconfig.active_session()["id"], "match")
        self.assertEqual(self.saved()["status"], "active")

    def test_close_keeps_the_lock_and_files_when_the_game_cannot_exit(self):
        with self.game({"ok": True, "in_game": False}), \
                mock.patch.object(session, "game_running", return_value=True), \
                mock.patch.object(session, "quit_game", return_value={"ok": False}), \
                mock.patch.object(session, "reconcile") as restore:
            code, out = run(["close", "--expected-dir", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "illegal"))
        restore.assert_not_called()
        self.assertEqual(matchconfig.active_session()["id"], "match")
        self.assertEqual(self.saved()["status"], "active")

    def test_close_does_not_quit_when_the_match_cannot_be_verified(self):
        with self.game({"ok": False, "error": "timeout"}), \
                mock.patch.object(session, "game_running", return_value=True), \
                mock.patch.object(session, "quit_game") as quit_game:
            code, out = run(["close", "--expected-dir", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "game_fault"))
        quit_game.assert_not_called()
        self.assertEqual(matchconfig.active_session()["id"], "match")

    def test_guarded_close_refuses_an_unidentified_game_during_setup(self):
        session.write_json(self.folder / "session.json", dict(self.saved(), status="starting", identity=None))
        with self.game({"ok": True, "in_game": True}), \
                mock.patch.object(session, "game_running", return_value=True), \
                mock.patch.object(session, "quit_game") as quit_game:
            code, out = run(["close", "--expected-dir", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "illegal"))
        quit_game.assert_not_called()
        self.assertEqual(matchconfig.active_session()["id"], "match")

    def test_close_does_not_quit_when_checkpoint_detects_the_wrong_game(self):
        with self.game({"ok": True, "in_game": True}, self.snapshot(1)), \
                mock.patch.object(session, "game_running", return_value=True), \
                mock.patch.object(session, "same_game", return_value=True), \
                mock.patch.object(session, "after_start"), mock.patch.object(session, "quit_game") as quit_game:
            code, out = run(["close", "--expected-dir", str(self.folder)])
        self.assertEqual((code, out["error"]), (1, "wrong_game"))
        quit_game.assert_not_called()
        self.assertEqual(matchconfig.active_session()["id"], "match")

    def expected(self, command):
        return [command, "--expected-id", "match", "--expected-instance", self.saved()["instance_id"]]

    def test_late_commands_never_reach_another_instance_or_turn(self):
        state = self.snapshot(223)
        for command in ("checkpoint", "close"):
            for k, v in [("--expected-id", "other"), ("--expected-instance", "a"*32), ("--expected-turn", "222")]:
                with self.subTest(command=command, arg=k), self.game({"ok": True, "in_game": True}, state), \
                        mock.patch.object(session, "game_running", return_value=True), \
                        mock.patch.object(session, "quit_game") as quit_game:
                    code, out = run([command, k, v])
                    self.assertEqual((code, out["error"]), (1, "wrong_game"))
                    quit_game.assert_not_called()
            with self.game({"ok": True, "in_game": True}, state, pid=5150), \
                    mock.patch.object(session, "game_running", return_value=True):
                self.assertEqual(run(self.expected(command))[1]["error"], "wrong_game")
        self.assertEqual(list((self.folder / "saves").iterdir()), [])

    def test_current_progress_is_distinct_and_reloaded_without_overwriting_checkpoint(self):
        state = self.snapshot(223)
        state["units"] = [{"id": 1, "x": 8, "y": 8}]
        with self.game({"ok": True, "in_game": True}, state):
            self.assertEqual(run(self.expected("checkpoint"))[0], 0)
        original = self.folder / "saves/T0223.SAV"
        before = original.read_bytes()
        state["units"][0].update(x=9, y=9)
        with self.game({"ok": True, "in_game": True}, state), \
                mock.patch.object(session, "game_running", return_value=True), \
                mock.patch.object(session, "after_start"), mock.patch.object(session, "quit_game") as quit_game:
            code, out = run(self.expected("close") + ["--keep-running"])
            self.assertEqual((code, out["saved"], out["latest_save"]), (0, True, "P0223.SAV"))
            self.assertFalse(any(out[k] for k in ("exited", "restored", "unlocked")))
            self.assertTrue(matchconfig.active_session())
            quit_game.assert_not_called()
        state["units"][0]["id"] = 15
        with self.game({"ok": True, "in_game": True}, state), \
                mock.patch.object(session, "game_running", side_effect=[True, False, False, False]), \
                mock.patch.object(session, "after_start"), \
                mock.patch.object(session, "quit_game", return_value={"ok": True, "exited": True}):
            code, out = run(self.expected("close"))
            self.assertEqual((code, out["latest_save"]), (0, "P0223.SAV"))
            self.assertTrue(all(out[k] for k in ("saved", "exited", "restored", "unlocked")))
        self.assertEqual(before, original.read_bytes())
        self.assertIsNone(matchconfig.active_session())
        old_instance = self.saved()["instance_id"]
        with self.game({"ok": True, "in_game": False}, state), mock.patch.object(session, "ensure_menu"), \
                mock.patch.object(session, "load_game", side_effect=lambda p: {"ok": True, "file": str(p)}) as loader:
            code, out = run(["resume", str(self.folder)])
            self.assertEqual(code, 0, out)
            self.assertFalse(out["attached"])
            self.assertNotEqual(old_instance, out["instance_id"])
            loader.assert_called_once_with(self.folder.resolve() / "saves/P0223.SAV")
        (self.folder / "saves/P0223.SAV").write_bytes(b"partial")
        with mock.patch.object(session, "load_game") as loader:
            with self.assertRaises(session.SessionError):
                session.load_latest(self.folder)
            loader.assert_not_called()

    def test_save_truncation_keeps_the_game_running_and_refuses_unverified_checkpoint(self):
        baseline = self.folder / "saves/start.SAV"
        baseline.write_bytes(native(222))
        session.save(self.folder, dict(self.saved(), save_layout=matchsaves.mge_layout(baseline)))
        for data in (b"", native(223)[:5000], native(223)[:14000], native(223)[:-1]):
            def partial(target):
                target.write_bytes(data)
                return {"ok": True, "file": str(target), "bytes": len(data)}
            with self.game({"ok": True, "in_game": True}, self.snapshot(223)), \
                    mock.patch.object(session, "game_running", return_value=True), \
                    mock.patch.object(session, "after_start"), mock.patch.object(session, "quit_game") as quit_game, \
                    mock.patch.object(matchsaves, "save_game", side_effect=partial):
                code, out = run(self.expected("close"))
                self.assertEqual((code, out["saved"], out["unlocked"]), (1, False, False))
                quit_game.assert_not_called()
                self.assertTrue(matchconfig.active_session())
                self.assertEqual(self.saved()["turn"], 222)
                self.assertFalse((self.folder / "saves/T0223.SAV").exists())
        (self.folder / "saves/T0223.SAV").touch()
        with self.game({"ok": True, "in_game": True}, self.snapshot(223)):
            self.assertEqual(run(self.expected("checkpoint"))[0], 1)
        self.assertEqual(self.saved()["turn"], 222)

    def test_recover_exited_rejects_missing_corrupt_and_wrong_root_sources(self):
        folder = self.folder / "backup"
        manifest = folder / "manifest.json"
        data = manifest.read_bytes()
        live = self.install / "CIV2.DAT"
        live.write_bytes(b"live")
        def rejected():
            with self.game({"ok": False, "error": "not_connected"}), \
                    mock.patch.object(session, "game_running", return_value=False):
                code, out = run(self.expected("recover-exited"))
                self.assertEqual((code, out["restored"], out["unlocked"]), (1, False, False))
            self.assertTrue(matchconfig.active_session())
            self.assertEqual(live.read_bytes(), b"live")

        manifest.unlink()
        rejected()
        manifest.write_bytes(data)
        replacement = self.folder / "other"
        replacement.mkdir()
        (replacement / "civ2.exe").touch()
        with mock.patch.dict(os.environ, CIV2AGENT_GAME=str(replacement)):
            rejected()
        (folder / self.saved()["instance_id"] / "CIV2.DAT").write_bytes(b"corrupt")
        rejected()

    def test_recover_exited_survives_interrupted_copy_and_is_idempotent(self):
        live = self.install / "CIV2.DAT"
        live.write_bytes(b"live")
        cmd = self.expected("recover-exited")
        with self.game({"ok": False, "error": "not_connected"}), \
                mock.patch.object(session, "game_running", return_value=False):
            with mock.patch("civ2lib.preservation.shutil.copy2", side_effect=OSError()):
                code, out = run(cmd)
                self.assertEqual((code, out["restored"], out["unlocked"]), (1, False, False))
                self.assertEqual(live.read_bytes(), b"live")
                self.assertTrue(matchconfig.active_session())
            code, out = run(cmd)
            self.assertEqual((code, out["saved"], out["exited"], out["restored"], out["unlocked"]),
                             (0, False, True, True, True))
            self.assertEqual(live.read_bytes(), b"user settings")
            self.assertIsNone(matchconfig.active_session())
            with mock.patch.object(session, "reconcile") as restore:
                self.assertTrue(run(cmd)[1]["already_recovered"])
                restore.assert_not_called()
            another = self.folder.parent / "another"
            another.mkdir()
            session.take_lock(another, {"id": "another"})
            self.assertEqual(matchconfig.active_session()["id"], "another")

    def test_recover_exited_never_claims_live_unknown_or_replaced_lock(self):
        cmd = self.expected("recover-exited")
        for running in (True, None):
            with self.game({"ok": False, "error": "not_connected"}), \
                    mock.patch.object(session, "game_running", return_value=running), \
                    mock.patch.object(session, "reconcile") as restore:
                self.assertEqual(run(cmd)[0], 1)
                restore.assert_not_called()
        session.write_json(session.lock_path(), dict(matchconfig.active_session(), instance_id="f"*32))
        with mock.patch.object(session, "reconcile") as restore:
            self.assertEqual(run(cmd)[1]["error"], "wrong_game")
            restore.assert_not_called()
        self.assertEqual(matchconfig.active_session()["instance_id"], "f"*32)

    def test_abnormal_exit_after_attachment_recovers_only_the_last_saved_turn(self):
        with self.game({"ok": True, "in_game": True}, self.snapshot(222)):
            self.assertEqual(run(self.expected("checkpoint"))[0], 0)
        with self.game({"ok": True, "in_game": True}, self.snapshot(223)):
            self.assertEqual(run(["resume", str(self.folder)])[1]["turn"], 223)
        with self.game({"ok": False, "error": "not_connected"}), \
                mock.patch.object(session, "game_running", return_value=False):
            code, out = run(self.expected("recover-exited"))
        self.assertEqual((code, out["saved"], out["turn"], out["latest_save"]), (0, False, 222, "T0222.SAV"))
        self.assertEqual(self.saved()["turn"], 222)
        self.assertEqual((out["status"], out["progress_gap"]), ("interrupted", True))
        self.assertEqual(self.saved()["interruption"], "process_exited")
        self.assertEqual(run(["resume", str(self.folder)])[1]["error"], "illegal")
        self.assertTrue(run(self.expected("recover-exited"))[1]["progress_gap"])

    def test_explicit_player_defeat_ends_the_match(self):
        evidence = dict(title="游戏结束", text="你的文明已被消灭！")
        with self.game({"ok": True, "in_game": False, "dialog_open": True}), \
                mock.patch.object(matchsaves, "current_dialog", return_value=evidence):
            code, out = run(["checkpoint"])
        self.assertEqual((code, out["error"]), (1, "game_over"))
        saved = self.saved()
        self.assertEqual((saved["status"], saved["end"]["turn"]), ("ended", 222))
        self.assertEqual(saved["outcome"], "defeat")
        with self.game({"ok": True, "in_game": True}, self.snapshot(223)):
            code, out = run(["checkpoint"])
        self.assertEqual(out["error"], "game_over")
        with self.game({"ok": False, "error": "not_connected"}), mock.patch.object(session, "game_running", lambda: False):
            code, out = run(["close"])
        self.assertEqual(code, 0)
        self.assertEqual(self.saved()["status"], "ended")
        self.assertIsNone(matchconfig.active_session())
        code, out = run(["resume", str(self.folder)])
        self.assertEqual(out["error"], "illegal")
        self.assertIn(evidence["text"], out["reason"])

    def test_explicit_victory_in_context(self):
        with self.game({"ok": True, "in_game": False, "dialog_open": True}), \
                mock.patch.object(matchsaves, "current_dialog", return_value=dict(title="胜利", text="你获得了胜利！")):
            code, out = run(["context", str(self.folder), "--goal", "接着玩"])
        self.assertEqual((code, out["status"], self.saved()["outcome"]), (0, "ended", "victory"))
        self.assertIn("结局：", (self.folder / "agent" / "context.md").read_text(encoding="utf-8"))

    def test_a_message_about_another_civ_does_not_end_the_game(self):
        with self.game({"ok": True, "in_game": True, "dialog_open": True}), \
                mock.patch.object(matchsaves, "current_dialog", return_value=dict(title="游戏结束", text="埃及人已被消灭！")):
            code, out = run(["checkpoint"])
        self.assertEqual((code, out["error"]), (1, "modal_open"))
        self.assertEqual(self.saved()["status"], "active")

    def test_a_restarted_game_does_not_end_the_match(self):
        with self.game({"ok": True, "in_game": False}, pid=5150):
            code, out = run(["checkpoint"])
        self.assertEqual((code, out["error"]), (1, "not_in_game"))
        self.assertEqual(self.saved()["status"], "active")
        record = self.saved()
        del record["game_pid"]
        (self.folder / "session.json").write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        with self.game({"ok": True, "in_game": False}):
            code, out = run(["checkpoint"])
        self.assertEqual(out["error"], "not_in_game")

    def test_menu_without_player_outcome_stops_play_without_calling_it_a_defeat(self):
        with self.game({"ok": True, "in_game": False}):
            code, out = run(["context", str(self.folder), "--goal", "接着玩"])
        self.assertEqual((code, out["status"]), (0, "interrupted"))
        self.assertNotIn("结局：", (self.folder / "agent" / "context.md").read_text(encoding="utf-8"))
        self.assertNotIn("outcome", self.saved())
        self.assertEqual(self.saved()["interruption"], "menu")
        self.assertTrue(self.saved()["progress_gap"])
        self.assertEqual(run(["checkpoint"])[1]["error"], "wrong_game")
        self.assertEqual(run(["resume", str(self.folder)])[1]["error"], "illegal")


if __name__ == "__main__":
    unittest.main()
