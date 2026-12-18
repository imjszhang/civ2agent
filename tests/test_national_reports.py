import copy
import json
from pathlib import Path
import unittest

from test_player_view import sample, receive, board, archive
from civ2lib.saves import progress


def example():
    s = sample()
    path = Path(__file__).parent / "fixtures/national_reports.json"
    s.update(turn=233, reports=json.loads(path.read_text(encoding="utf-8")))
    s["civ"].update(research_cost=10, beakers=9)
    s["cities"][0].update(improvement_names=["皇宫", "图书馆"])
    s["cities"].append(dict(s["cities"][0], index=3, id=9, x=4, improvement_names=["图书馆"]))
    return s


class NationalReports(unittest.TestCase):
    def test_groups_are_independent(self):
        for mask in range(8):
            s = example()
            for i, name in enumerate(s["reports"]):
                if not mask & (1 << i):
                    s["reports"][name] = None
            self.assertTrue(board.complete_snapshot(s))
            self.assertEqual(receive("snapshot", s), s)
            self.assertEqual(archive._visible_board(s)["reports"], s["reports"])

    def test_reject_before_filter_and_replay(self):
        for change in (
            lambda s: s.pop("reports"),
            lambda s: s.update(human_turn=False),
            lambda s: s.update(desktop_paused=True),
            lambda s: s.update(dialog_id="blocked"),
            lambda s: s.update(tax_window=dict(max_rate=10, tax_rate=2, science_rate=8, lux_rate=0)),
            lambda s: s["reports"].update(other="secret"),
            lambda s: s["reports"]["score"].update(people=True),
            lambda s: s["reports"]["score"].update(peace=0),
            lambda s: s["reports"]["score"].update(pollution=10),
            lambda s: s["reports"]["score"].update(total=71),
            lambda s: s["reports"]["demographics"].pop("approval"),
            lambda s: s["reports"]["demographics"]["population"].update(leader="secret"),
            lambda s: s["reports"]["demographics"]["approval"].update(rank=8),
            lambda s: s["reports"]["demographics"]["family_size_tenths"].update(value=4.5),
            lambda s: s["reports"]["finance"].update(income=3),
            lambda s: s["reports"]["finance"].update(turns_per_advance=1),
            lambda s: s["reports"]["finance"].update(balance=-3),
            lambda s: s["reports"]["finance"]["cities"][0].update(id=1),
            lambda s: s["reports"]["finance"]["cities"][1].update(x=2),
            lambda s: s["reports"]["finance"]["cities"][1].update(science=0),
            lambda s: s["reports"]["finance"]["maintenance"][0].update(count=2),
            lambda s: s["reports"]["finance"]["maintenance"][0].update(cost=1),
            lambda s: s["reports"]["finance"]["maintenance"][1].update(name="\ufffd"),
        ):
            s = example()
            change(s)
            with self.subTest(change=change.__code__.co_firstlineno):
                result = receive("snapshot", s)
                self.assertEqual(result.get("error"), "protocol_mismatch")
                self.assertNotIn("secret", str(result))
                self.assertFalse(board.complete_snapshot(s))
                with self.assertRaises(ValueError):
                    archive._visible_board(s)

    def test_continuity_and_saved_progress_include_report(self):
        s = example()
        t = copy.deepcopy(s)
        t["reports"]["demographics"]["population"]["rank"] = 4
        self.assertTrue(board.complete_snapshot(t))
        self.assertNotEqual(progress(s), progress(t))
        self.assertNotEqual(board.continuation_state(s), board.continuation_state(t))
        t = copy.deepcopy(s)
        t["cities"][1].update(id=99, index=1)
        self.assertEqual(board.continuation_state(s), board.continuation_state(t))


if __name__ == "__main__":
    unittest.main()
