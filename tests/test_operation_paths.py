"""The native entry point, request, visible effect and follow-up are separate evidence."""
from copy import deepcopy
import json
from pathlib import Path
import re
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "cli"))
from civ2lib import dialogs, operations, pipe


class Operations(unittest.TestCase):
    def test_native_map_and_client_are_closed_under_the_same_actions(self):
        text = (ROOT / "dll/operation.h").read_text()
        entries = re.findall(r'\{"([a-z_]+)", "([a-z_]+)", (?:true|false)\}', text)
        expected = set(operations.PATHS) | set(operations.LIFECYCLE)
        self.assertEqual(len(entries), len(expected))
        self.assertEqual({name.replace("_", "-") for name, _ in entries}, expected)
        for name, path in entries:
            request = dict(op="act", name=name, id=97)
            if name == "end_turn":
                request = dict(op="end_turn", id=97)
            success = dict(ok=True, id=97, action_path=path)
            self.assertTrue(operations.bound_reply(request, success))
            for result in (dict(ok=True, id=97), dict(success, id=True), dict(success, id=96),
                           dict(success, action_path="other"), dict(success, action_path=None),
                           dict(success, action_path="windows_dialog"), dict(ok=False, id=97, dispatched=True)):
                with self.subTest(request=request, result=result):
                    self.assertFalse(operations.bound_reply(request, result))
        opening = dict(op="skip_intro", id=4)
        self.assertTrue(operations.bound_reply(opening, dict(ok=True, id=4, action_path="game_intro")))
        self.assertFalse(operations.bound_reply(opening, dict(ok=True, id=4, action_path="game_movie")))
        request = dict(op="act", name="respond", windows=True, id=3)
        for variant in operations.PATHS["respond"]:
            result = dict(ok=True, id=3, action_path=variant)
            self.assertEqual(operations.bound_reply(request, result), variant == "windows_dialog")
            self.assertEqual(operations.bound_reply(dict(request, windows=False), result), variant != "windows_dialog")

    def test_ids_do_not_escape_and_never_retry_an_unconfirmed_write(self):
        with patch("builtins.open") as connect, patch.object(pipe.slot_process, "verify", return_value=4), \
                patch.object(pipe.secrets, "randbelow", return_value=16):
            stream = connect.return_value
            def exchange(request, response):
                stream.reset_mock()
                stream.read.return_value = (json.dumps(response) + "\n").encode()
                reply = pipe.exchange(request, 0)
                stream.write.assert_called_once()
                wire = json.loads(stream.write.call_args.args[0])
                if request["op"] == "act":
                    self.assertEqual(wire["id"], 17)
                self.assertNotIn("id", reply)
                return reply
            op = dict(op="act", name="move")
            success = dict(ok=True, id=17, action_path="game_move")
            self.assertTrue(exchange(op, success)["ok"])
            self.assertNotIn("id", op)
            for corrupt in (dict(success, id=16), dict(success, action_path="unit_menu"), dict(ok=True, id=17)):
                r = exchange(op, corrupt)
                self.assertFalse(r["ok"])
                self.assertIsNot(r.get("dispatched"), False)
            self.assertFalse(exchange(dict(op="menu"), success)["ok"])

    def test_quit_verifies_question_rows_and_separate_buttons(self):
        q = dict(via="game", title="确认", kind="list", dialog_id="10-6",
                 text="您确定要放弃了吗?\n", options=[dict(index=0, text="否", id=0),
                 dict(index=1, text="是", id=1), dict(index=2, text="确定")])
        self.assertTrue(dialogs.quit_confirmation(q))
        self.assertTrue(dialogs.quit_confirmation(dict(q, options=q["options"][:2])))
        for change in (dict(kind="controls"), dict(via="windows"), dict(dialog_id=None), dict(text="确定要开战吗?"),
                       dict(edits=[{}]), dict(options=[*q["options"], dict(index=3,text="取消")])):
            self.assertFalse(dialogs.quit_confirmation(dict(q, **change)))
        for change in (dict(id=0), dict(disabled=True), dict(index=0), dict(text="否")):
            changed = deepcopy(q)
            changed["options"][1].update(change)
            self.assertFalse(dialogs.quit_confirmation(changed))
        ambiguous = dict(q, options=q["options"] + [dict(index=3, text="是")])
        self.assertIsNone(dialogs.option_with(ambiguous, "是"))
        with patch.object(dialogs, "choose") as send:
            self.assertFalse(dialogs.press_ok(q, "确认")["ok"])
            self.assertFalse(dialogs.press_ok(dict(q, options=[q["options"][2]]), "存档完毕")["ok"])
            send.assert_not_called()
