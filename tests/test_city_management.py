"""The same closed city tables cross the pipe, archives and gateway."""
import copy
import json
from pathlib import Path
import unittest

from test_national_reports import example, receive, board, archive, progress


def sample():
    state = example()
    p = Path(__file__).parent / "fixtures/city_management.json"
    state["reports"]["city_management"] = json.loads(p.read_text(encoding="utf-8"))
    state["tiles"].extend(dict(x=x, y=y, t=2, f=0) for x,y in ((1,3), (3,1), (4,2)))
    return state


class CityDisplay(unittest.TestCase):
    def test_groups(self):
        for mask in range(32):
            s = sample()
            for i, keys in enumerate((("economy",), ("citizens",), ("grain", "production"),
                                      ("worked_tiles", "unworked_tiles"), ("wonders",))):
                if not mask & (1 << i):
                    for r in s["reports"]["city_management"]["cities"]:
                        for k in keys:
                            r[k] = None
            self.assertTrue(board.complete_snapshot(s))
            self.assertEqual(receive("snapshot", s), s)
            self.assertEqual(archive._visible_board(s)["reports"], s["reports"])

    def test_closed(self):
        cases = (
            lambda r: r.update(extra=0),
            lambda r: r.update(x=6),
            lambda r: r.update(size=1),
            lambda r: r["economy"].update(secret="hidden"),
            lambda r: r["economy"].update(net_shields=False),
            lambda r: r["economy"].update(disorder=True),
            lambda r: r["economy"].update(effective_trade=7),
            lambda r: r["economy"].update(food_surplus=-1),
            lambda r: r["economy"].update(support_shields=0),
            lambda r: r["citizens"].update(content=0),
            lambda r: r["grain"].update(full=True),
            lambda r: r["production"].update(icons=-1),
            lambda r: r["worked_tiles"][0].update(center=False),
            lambda r: r["worked_tiles"][0].update(y=0),
            lambda r: r["worked_tiles"][1].update(owner=4),
            lambda r: r["unworked_tiles"][0].update(x=1,y=3),
            lambda r: r["unworked_tiles"][0].update(shields=1),
            lambda r: r.update(unworked_tiles=None),
            lambda r: r.update(wonders=[" "]),
        )
        for change in cases:
            s = sample()
            change(s["reports"]["city_management"]["cities"][0])
            with self.subTest(line=change.__code__.co_firstlineno):
                self.assertFalse(board.complete_snapshot(s))
                self.assertEqual(receive("snapshot", s).get("error"), "protocol_mismatch")
                with self.assertRaises(ValueError):
                    archive._visible_board(s)

    def test_binding_and_blocks(self):
        for change in (
            lambda s: s["reports"]["city_management"].update(turn=232),
            lambda s: s["reports"]["city_management"]["cities"].reverse(),
            lambda s: s["reports"]["city_management"]["cities"].pop(),
            lambda s: s["reports"].pop("city_management"),
            lambda s: s.update(human_turn=False),
            lambda s: s.update(desktop_paused=True),
            lambda s: s["tiles"].pop(2),
            lambda s: s["foreign_cities"][0].update(economy={}),
        ):
            s = sample()
            change(s)
            self.assertFalse(board.player_snapshot(s))
        s = sample()
        s["reports"].update(score=None, demographics=None, finance=None)
        s.update(human_turn=False)
        self.assertFalse(board.player_snapshot(s))
        s["reports"]["city_management"] = None
        self.assertTrue(board.player_snapshot(s))

    def test_reload_compaction_and_change_detection(self):
        s = sample()
        t = copy.deepcopy(s)
        t["cities"][1].update(index=2, id=105)
        self.assertEqual(board.continuation_state(s), board.continuation_state(t))
        t["reports"]["city_management"]["cities"][0]["economy"]["science"] += 1
        self.assertTrue(board.complete_snapshot(t))
        self.assertNotEqual(board.continuation_state(s), board.continuation_state(t))
        self.assertNotEqual(progress(s), progress(t))
