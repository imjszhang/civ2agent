import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
from civ2lib import commands


def board(turn=4, **fields):
    return dict(ok=True, in_game=True, turn=turn, **fields)


MODAL = dict(ok=False, error="modal_open", turn_ended=False, turn=4)


class Receipts(unittest.TestCase):
    def action(self, name, reply, before=None, after=None):
        args = {"unit": 0} if name in ("move", "found-city", "goto") else {}
        if name in ("move", "goto"):
            args.update(x=2, y=4)
        import json
        command, params = commands.call_args(name, json.dumps(args))
        pipe = Mock(side_effect=[before or board(), reply, after or board()])
        with patch.object(commands, "transact", pipe):
            req, result = commands.run(command, params, 2)
        self.assertEqual([c.args[0] for c in pipe.call_args_list if c.args[0]["op"] != "snapshot"], [req])
        for key in reply:
            self.assertEqual(result[key], reply[key])
        return result

    def test_ack_not_another_turn(self):
        r = self.action("end-turn", dict(ok=True, turn=4))
        self.assertIs(r["turn_advanced"], False)
        self.assertIs(r["action_applied"], False)
        self.assertIsNone(r["pending_action"])

    def test_modal_then_advanced(self):
        r = self.action("end-turn", MODAL, after=board(5))
        self.assertEqual((r["turn_before"], r["turn_after"]), (4, 5))
        self.assertTrue(r["turn_advanced"] and r["requires_response"] and r["action_applied"])
        self.assertIsNone(r["pending_action"])

    def test_unresolved(self):
        r = self.action("end-turn", MODAL)
        self.assertIsNone(r["action_applied"])
        self.assertEqual(r["pending_action"], "end-turn")

    def test_city_and_close(self):
        u = dict(index=0, id=3, x=1, y=5)
        pre = board(units=[u], cities=[])
        post = board(cities=[dict(x=1,y=5)])
        self.assertTrue(self.action("found-city", MODAL, pre, post)["action_applied"])
        self.assertIsNone(self.action("found-city", MODAL, pre, pre)["action_applied"])
        self.assertTrue(self.action("close-city", MODAL, board(city_window={"city":0}), board(city_window=None))["action_applied"])

    def test_unit_slot_reuse(self):
        u = dict(index=0, id=1, x=1, y=5)
        for name in ("move","goto"):
            for uid, expected in [(1,True),(2,None)]:
                r = self.action(name, MODAL, board(units=[u]), board(units=[dict(u,id=uid,x=2)]))
                self.assertIs(r["action_applied"], expected)

    def test_timeout_and_sampling_failure(self):
        r = self.action("end-turn", dict(ok=False,error="timeout"))
        self.assertIsNone(r["turn_after"])
        self.assertIsNone(r["action_applied"])
        r = self.action("end-turn", dict(ok=True,turn=5), OSError(), OSError())
        self.assertIsNone(r["turn_advanced"])
        self.assertIsNone(r["action_applied"])
