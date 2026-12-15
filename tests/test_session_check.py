"""Offline regression for the live session driver's turn and reload checks."""
import importlib.util
import unittest
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
spec = importlib.util.spec_from_file_location("session_driver", Path(__file__).with_name("session_check.py"))
driver = importlib.util.module_from_spec(spec)
with patch("civ2lib.config.game_root", return_value=Path(".")):
    spec.loader.exec_module(driver)


class SessionDriver(unittest.TestCase):
    def test_reloaded_ids_are_local(self):
        def board(ids, x=1):
            rows = [dict(index=i, id=n, x=x, y=3) for i,n in enumerate(ids)]
            state = dict(ok=True, in_game=True, turn=3, year=-3900, civ={"leader":"test"}, cities=[], units=rows)
            with patch.object(driver,"cli",return_value=state):
                return driver.visible_board()
        self.assertIsNotNone(board([20,24]))
        self.assertEqual(board([20,24]), board([1,6]))
        self.assertNotEqual(board([20,24]), board([1,6],2))
        self.assertIsNone(board([1,1]))

    def test_check_state_after_dialog_before_reposting(self):
        responses = [dict(ok=True,turn=2), dict(ok=False,error="modal_open",turn_ended=False,turn_advanced=False),
                     dict(ok=True,turn=3)]
        with patch.object(driver,"drain"), patch.object(driver,"cli",side_effect=responses) as cli, \
                patch.object(driver,"check") as check:
            driver.play_turn()
            self.assertEqual([c.args[1] for c in cli.call_args_list], ["checkpoint","end-turn","state"])
            self.assertTrue(check.call_args.args[1])
