"""Synthetic game control. Input is recorded only, never sent to Civ2."""
from contextlib import ExitStack
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'cli'))
from civ2lib import terminal_exit as tx
from civ2lib.store import SessionError

NOTICE = dict(via="game", kind="controls", window=13, title="国防顾问",
              text="罗马已经被苏人所灭亡.", options=[dict(index=0, text="确定")])
PANEL = dict(NOTICE, dialog_id="12-9")
MENU = dict(PANEL, title="文明", window=16, dialog_id="12-13",
            options=[dict(index=0, text="开始新游戏"), dict(index=1, text="取消")])


class CheckedExit(TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.session = dict(id="own", turn=9, saved_turn=9, saved_seq=0, saved_hash="", game_pid=12,
                            setup=[dict(title="文明", chosen="开始新游戏")],
                            instance_id="test", status="ended", outcome="defeat",
                            end={"outcome": "defeat"}, identity={"civ": "罗马人"})
        a = dict(kind="intent", turn=9, request_id="only", seq=1)
        b = dict(id="own", turn=9, turn_before=9, turn_after=9, turn_advanced=False, instance_id="test",
                 request_id="only", kind="result", seq=2, dispatched=True, effect="applied",
                 action_applied=True, hash="a"*64, dialog=NOTICE, dialog_id="12-9")
        self.last = b
        stack.enter_context(patch.object(tx.turn_records, "Records", return_value=SimpleNamespace(rows=[a,b])))
        self.saved = stack.enter_context(patch.object(tx, "save"))
        self.pid = stack.enter_context(patch.object(tx.dialogs, "game_pid", return_value=12))
        self.running = stack.enter_context(patch.object(tx.dialogs, "game_running", side_effect=[True, False]))
        self.menu = stack.enter_context(patch.object(tx.dialogs, "read_menu"))
        self.screens(PANEL, PANEL, MENU, MENU)
        self.sent = stack.enter_context(patch.object(tx.dialogs, "transact", side_effect=[
            dict(ok=True, index=0, text="确定", via="game"), dict(ok=True,game_pid=12,in_game=False),
            dict(ok=False,error="not_connected")]))
        stack.enter_context(patch.object(tx.time, "sleep"))

    def screens(self,*items):
        self.menu.side_effect = [dict(game_pid=12, ok=True, dialog=d, dialog_id=d.get("dialog_id")) for d in items]

    def close(self):
        return tx.close(None, self.session, lambda: None)

    def test_exit_exactly_once(self):
        self.assertTrue(self.close()["exited"])
        self.saved.assert_called_once()
        with self.assertRaises(SessionError):
            self.close()
        self.assertEqual([c.args[0] for c in self.sent.call_args_list], [
            dict(op="act", name="respond", option=0, dialog_id="12-9",expected_pid=12,expected_turn=9),
            dict(op="hello"), dict(op="act", name="respond", text="取消", dialog_id="12-13",expected_pid=12)])

    def test_unknown_or_old_receipt_never_submits(self):
        for changed in ({"effect":"unknown"},{"turn_after":10},{"instance_id":"old"},{"dispatched":False},
                        {"action_applied":False},{"id":"other"},{"dialog_id":"99-9"}):
            with patch.dict(self.last, changed), self.assertRaises(SessionError):
                self.close()
        self.sent.assert_not_called()
        self.saved.assert_not_called()

    def test_no_fallback_on_changed_notice(self):
        self.screens(PANEL, dict(PANEL, dialog_id="12-10"))
        with self.assertRaises(SessionError):
            self.close()
        self.sent.assert_not_called()
        self.assertIn("terminal_close", self.session)

    def test_click_loss_or_pid_change_is_not_retried(self):
        self.sent.side_effect=[dict(ok=False, error="timeout")]
        for _ in range(2):
            with self.assertRaises(SessionError):
                self.close()
        self.sent.assert_called_once()

    def test_replaced_process(self):
        self.pid.return_value=1234
        with self.assertRaises(SessionError):
            self.close()
        self.sent.assert_not_called()

    def test_unknown_screen_after_notice(self):
        self.screens(PANEL,PANEL,dict(PANEL, title="选择科技",dialog_id="12-19"))
        with self.assertRaises(SessionError):
            self.close()
        self.sent.assert_called_once()

    def test_menu_replaced(self):
        self.screens(PANEL,PANEL,MENU,dict(MENU,dialog_id="12-23"))
        with self.assertRaises(SessionError):
            self.close()
        self.assertEqual(self.sent.call_count, 2)

    def test_no_exit_from_unrelated_menu(self):
        self.screens(PANEL,PANEL,dict(MENU,title="史册"))
        with self.assertRaises(SessionError):
            self.close()
        self.sent.assert_called_once()

    def test_wrong_native_return(self):
        self.sent.side_effect=[dict(ok=True,index=0,text="确定",via="windows")]
        with self.assertRaises(SessionError):
            self.close()
        self.sent.assert_called_once()
