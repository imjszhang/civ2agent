"""The same typed player boundaries apply before a pipe read and after archival."""
import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_decision_archive import append, encode, pack, plan

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import civ2archive as archive
from civ2lib import board, dialogs, pipe


FIRST = "snapshots/T0001.json"
DIALOG = dict(title="选择", text="", window=1, kind="list", via="game", default=0,
              options=[dict(index=0, text="确定", id=2)], edits=[dict(index=0, text="JS")])


def sample():
    state = json.loads(pack()[FIRST])
    state["player_view"] = 1
    state["civ"].update(techs=[1], tech_names=["青铜器"], beakers=None, research_cost=None)
    state["cities"] = [dict(index=0, id=3, name="北京", x=2, y=2, size=2, building=0, building_name="移民",
                            food=None, shields=None, improvements=None, improvement_names=[],
                            output=dict(food=4, shields=3, trade=2))]
    state["units"] = [dict(index=1, id=5, x=2, y=2, type=2, name="卫队", veteran=False, moves_left=1,
                           orders=0, att=1, home=0, role=None, hp_lost=None, **{"def": 1})]
    state["foreign_units"] = [dict(x=1, y=1, civ=2, type=2, name="卫队")]
    state["foreign_cities"] = [dict(x=10, y=0, owner=None, name=None, size=5)]
    state["tiles"] = [dict(x=2, y=2, t=130, f=2), dict(x=10, y=0, t=None, f=18)]
    state["diplomacy"] = [dict(civ=2, name="对方", status="peace", embassy=False)]
    return state


def receive(op, body):
    with patch("builtins.open") as opened:
        stream = opened.return_value
        stream.read.return_value = encode(body) + b"\n"
        result = pipe.exchange({"op": op}, 1)
        stream.write.assert_called_once()
        return result


class PlayerReads(unittest.TestCase):
    def test_compatible_wire_and_stable_board(self):
        s = sample()
        s["lease"] = dict(client="player", idle_s=1)
        self.assertTrue(board.complete_snapshot(s))
        self.assertEqual(receive("snapshot", s), s)
        s["civ"].update(beakers=2135, research_cost=2479)
        self.assertTrue(board.complete_snapshot(s))
        s.update(dialog=DIALOG, dialog_id="1-1", city_window=dict(city=None, name=None, modal=True))
        self.assertFalse(board.complete_snapshot(s))
        self.assertEqual(receive("snapshot", s), s)
        menu = dict(ok=True, in_game=False, game_pid=2, dialog=DIALOG, dialog_id="1-1",
                    city_window=None, tax_window=None, notice=None)
        self.assertEqual(receive("menu", menu), menu)
        self.assertTrue(receive("snapshot", dict(menu, player_view=1))["ok"])
        self.assertEqual(receive("snapshot", menu)["error"], "protocol_mismatch")
        blocked = dict(ok=False, dispatched=False, error="modal_open", reason="文件名",
                       dialog=dict(title="文件", text="", via="windows", kind="file", file="T.SAV",
                                   options=[dict(button=5, index=0, text="打开")]))
        self.assertEqual(receive("snapshot", blocked), blocked)

    def test_marker_does_not_authorize_unknown_or_nested_data(self):
        for change in (
            lambda s: s.update(player_view=True),
            lambda s: s.update(player_view=2),
            lambda s: s.update(in_game=False),
            lambda s: s.update(hidden="secret"),
            lambda s: s.update(lease=dict(client={"hidden": "secret"}, idle_s=1)),
            lambda s: s.update(notice=dict(title="标题", text=dict(hidden="secret"))),
            lambda s: s["civ"].update(tech_names=[dict(hidden="secret")]),
            lambda s: s["civ"].update(beakers=3),
            lambda s: s["civ"].update(beakers=-4, research_cost=5),
            lambda s: s["civ"].update(beakers=0, research_cost=0),
            lambda s: s["civ"].update(beakers=6, research_cost=5),
            lambda s: s["cities"][0].update(food=3),
            lambda s: s["cities"][0].update(improvements=[]),
            lambda s: s["cities"][0]["output"].update(hidden="secret"),
            lambda s: s["cities"][0].update(improvement_names=[dict(hidden="secret")]),
            lambda s: s["foreign_units"][0].update(hp_lost=3),
            lambda s: s["foreign_cities"][0].update(owner=4),
            lambda s: s["units"][0].update(role=1),
            lambda s: s["units"][0].update(hp_lost=1),
            lambda s: s["tiles"][0].update(t=0x40),
            lambda s: s["tiles"][0].update(f=1),
            lambda s: s["diplomacy"][0].update(status={"hidden": "secret"}),
        ):
            s = sample()
            change(s)
            with self.subTest(line=change.__code__.co_firstlineno):
                self.assertFalse(board.complete_snapshot(s))
                result = receive("snapshot", s)
                self.assertEqual(result["error"], "protocol_mismatch")
                self.assertNotIn("secret", str(result))

    def test_popup_and_event_shapes(self):
        for dialog in (dict(DIALOG, title="外交部·情报报告", text="secret"),
                       dict(DIALOG, options=[dict(index=0, text=dict(hidden="secret"))]),
                       dict(DIALOG, edits=[dict(index=0, text="JS", hidden="secret")])):
            self.assertEqual(receive("snapshot", dict(sample(), dialog=dialog))["error"], "protocol_mismatch")
            self.assertEqual(receive("events", dict(ok=True, events=[dict(type="dialog", dialog=dialog)]))["error"],
                             "protocol_mismatch")
        events = dict(ok=True, events=[dict(type="dialog", dialog=DIALOG),
                                      dict(type="city_lost", x=2, y=2, name="北京")])
        self.assertEqual(receive("events", events), events)
        events["events"][1]["owner"] = 2
        self.assertEqual(receive("events", events)["error"], "protocol_mismatch")

    def test_old_archive_stays_readable_but_unmarked_pipe_is_refused(self):
        old = json.loads(pack()[FIRST])
        self.assertTrue(board.complete_snapshot(old))
        self.assertEqual(receive("snapshot", old)["error"], "protocol_mismatch")
        hello = dict(ok=True, player_view=1, protocol=6)
        self.assertEqual(receive("hello", hello), hello)
        self.assertEqual(receive("hello", dict(hello, player_view=True))["error"], "protocol_mismatch")

    def test_duplicate_fields_never_echo_rejected_bytes(self):
        with patch("builtins.open") as opened:
            opened.return_value.read.return_value = (
                b'{"ok":true,"protocol":6,"player_view":{"hidden":"secret"},"player_view":1}\n')
            result = pipe.exchange({"op": "hello"}, 1)
        self.assertEqual(result["error"], "cli_fault")
        self.assertNotIn("secret", str(result))


class Replay(unittest.TestCase):
    def review(self, files, turn=1):
        with tempfile.TemporaryDirectory() as root, patch.object(
                archive, "read_version", return_value=({"decisions": {}}, files)):
            return archive.review(Path(root), "sample", turn)["turns"][0]

    def test_legacy_snapshots_summaries_and_early_decisions(self):
        files = pack()
        state = sample()
        del state["player_view"]
        state.update(notice={"text": "secret"})
        state["cities"][0].update(improvements="secret", building_name={"hidden": "secret"})
        state["units"][0].update(role="secret")
        state["civ"].update(beakers=71, research_cost=73)
        files[FIRST] = encode(state)
        files["turns.jsonl"] = encode(dict(turn=1, cities=[dict(name="北京", hidden="secret")], beakers=71))
        plan(files, 1)
        append(files, 1, "intent", "a", command="respond", args={"option": 0, "other": "secret"},
               context={"dialog": {"text": "secret"}}, plan_id="p1", step=1)
        append(files, 1, "result", "a", command="respond", dialog={"text": "secret"})
        append(files, 2, "intent", "b", command="respond", args={}, snapshot=dict(state, turn=2, dialog={"title": "secret"}))
        original = copy.deepcopy(files)
        archive.inspect(files, "sample", None)
        first, early = self.review(files), self.review(files, 2)
        self.assertEqual(original, files)
        self.assertNotIn("secret", str((first, early)))
        self.assertNotIn("beakers", first)
        self.assertEqual(first["decisions"][0]["steps"], ["观察", "继续"])
        self.assertEqual(first["decisions"][1]["args"], {"option": 0})
        self.assertIsNone(early["snapshot"])
        for frame in (first["snapshot"], early["decisions"][0]["snapshot"]):
            self.assertEqual(frame["visibility"], "legacy-limited")
            self.assertEqual(frame["cities"][0]["name"], "北京")
            self.assertNotIn("beakers", frame["civ"])
            self.assertNotIn("foreign_units", frame)
            self.assertNotIn("tiles", frame)

    def test_v1_preserved_and_invalid_claim_refused(self):
        files = pack()
        s = sample()
        files[FIRST] = encode(s)
        append(files, 1, "intent", "a", command="respond", args={}, context={"dialog": DIALOG})
        following = dialogs.displayed({"dialog": DIALOG, "dialog_id": "7-2"})
        append(files, 1, "result", "a", command="respond", dialog_id="7-2", dialog=following)
        entry = self.review(files)
        self.assertEqual(entry["snapshot"], s)
        self.assertEqual(entry["decisions"][0]["context"]["dialog"], DIALOG)
        self.assertEqual(entry["decisions"][1]["dialog"]["dialog_id"], "7-2")
        self.assertFalse(board.player_windows({"dialog": dict(following, dialog_id={"hidden": 1})}))
        s["foreign_units"][0].update(orders=1)
        files[FIRST] = encode(s)
        with self.assertRaisesRegex(ValueError, "incomplete player snapshot"):
            archive.inspect(files, "sample", None)
        with self.assertRaisesRegex(ValueError, "invalid player snapshot"):
            self.review(files)


if __name__ == "__main__":
    unittest.main()
