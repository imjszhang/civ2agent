"""The pipe is a trust boundary. An error name is never proof of zero input."""
import io
import json
from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import patch

from test_receipts import board, DIALOG, WINDOW, TIMEOUT
from civ2lib import commands, dialogs, pipe, receipts


class NativeGuard(TestCase):
    def exercise(self, name="respond", new=None, *, change=None, after=None, windows=False):
        wire_name = name.replace("-", "_")
        request = dict(op="act", name=wire_name, dialog_id="101-4", expected_turn=4, expected_pid=101)
        before = board(dialog_id=request["dialog_id"])
        if name == "respond":
            before["dialog"] = dict(DIALOG, via="windows" if windows else "game")
            request["option"] = 0
        elif name == "rates":
            before["tax_window"] = dict(tax=4)
        else:
            before["city_window"] = WINDOW
        calls = []

        def transact(payload, connect_s):
            calls.append(payload["op"])
            if len(calls) == 1:
                return before
            if payload["op"] == "act":
                proof = dict(v=1, stage="before_action", name=wire_name, game_pid=101,
                             turn=4, target_id="101-4", dialog_id=new)
                value = dict(ok=False, id=payload.get("id"), error="stale_dialog", reason="opaque",
                             dispatched=False, target_guard=proof)
                if change:
                    change(value)
                return value
            sample = after if after is not None else board(dialog_id=new, dialog=DIALOG if new else None)
            return {"background": True, "desktop_paused": False, **sample}

        with patch.object(dialogs, "transact", transact):
            result = (dialogs.choose(request, window_action=True) if name == "respond"
                      else receipts.execute(name, request, 2, transact))
        self.assertNotIn("id", request)
        self.assertEqual(calls[:2], ["menu" if name == "respond" else "snapshot", "act"])
        self.assertIn(calls[2:], ([], ["snapshot"]))
        return result, len(calls)

    def test_only_log_retains_origin_and_internal_evidence(self):
        for name in ("respond", "close-city", "produce", "rates"):
            for new in (None, "101-5"):
                with self.subTest(name=name, new=new):
                    result, count = self.exercise(name, new)
                    self.assertEqual(count, 3)
                    self.assertEqual(result["expired_dialog_id"], "101-4")
                    self.assertEqual(result["dialog_id"], new)
                    self.assertEqual(result["effect"], "blocked")
                    self.assertEqual((result["turn_before"], result["turn_after"]), (4, 4))
                    for key in ("ok","raw_ok","dispatched","action_applied","turn_advanced","acknowledgement"):
                        self.assertIs(result[key], False)
                    self.assertIs(result["requires_response"], bool(new))
                    with patch("sys.stdout", new_callable=io.StringIO) as out, patch.object(commands, "log_session") as log:
                        commands.emit(result, name=name)
                        public = json.loads(out.getvalue())
                        self.assertNotIn("id", public)
                        self.assertNotIn("target_guard", public)
                        self.assertNotIn("refusal_stage", public)
                        logged = pipe.summarize(name, log.call_args.args[2])
                        self.assertEqual(logged["refusal_stage"], "native")
                        self.assertEqual(logged["target_guard"]["dialog_id"], new)
                        self.assertEqual(pipe.summarize(name, public)["refusal_stage"], "cli")

    def test_bad_proof_never_enters_observation_or_recovery(self):
        mutations = [lambda v: v.pop("id"), lambda v: v.pop("target_guard"),
                     lambda v: v["target_guard"].pop("dialog_id"),
                     lambda v: v.update(id=v["id"]+1)]
        for key, bad in dict(id=True, dispatched=True, error="no_dialog", ok=True, expired_dialog_id="101-4",
                             action_applied=True, effect="applied", refusal_stage="native").items():
            mutations.append(lambda v,k=key,b=bad: v.update({k:b}))
        for key, bad in dict(v=True, stage="after_action", name="end_turn", target_id="101-1",
                             turn=4.0, game_pid=102, unrecognized=True).items():
            mutations.append(lambda v,k=key,b=bad: v["target_guard"].update({k:b}))
        for name in ("respond", "close-city", "produce", "rates"):
            for mutate in mutations:
                result, count = self.exercise(name, change=mutate)
                self.assertEqual(count, 2)
                self.assertNotIn("expired_dialog_id", result)
                self.assertEqual(result["effect"], "unknown")
        self.assertNotIn("expired_dialog_id", self.exercise(windows=True)[0])

    def test_recheck_must_confirm_same_generation_or_clear_state(self):
        for new in ("101-4","101-3","102-5","101-05","101-9007199254740992"):
            self.assertNotIn("expired_dialog_id", self.exercise(new=new)[0])
        for after in (TIMEOUT, board(turn=5), board(game_pid=102), board(dialog_id="101-6", dialog=DIALOG),
                      board(background=False), board(desktop_paused=True), board(unidentified_modal=True), board(dialog_open=True),
                      board(city_window=WINDOW), board(tax_window={"tax":4})):
            self.assertNotIn("expired_dialog_id", self.exercise(after=after)[0])
        self.assertNotIn("expired_dialog_id", self.exercise(new="101-5", after=board())[0])

    def test_unverified_stale_fields_cannot_synthesize_arrival_or_resolution(self):
        def contaminate(value):
            value.pop("target_guard")
            value.update(turn=5, window_resolved=True, checkpoint={"verified": True})
        for name in ("respond", "rates", "produce", "close-city"):
            result, count = self.exercise(name, change=contaminate)
            self.assertEqual(count, 2)
            self.assertIsNone(result["turn_after"])
            self.assertIsNone(result["turn_advanced"])
            self.assertIsNone(result["dispatched"])
            self.assertTrue({"window_resolved", "checkpoint", "expired_dialog_id"}.isdisjoint(result))

    def test_save_confirmation_is_not_an_independent_window_action(self):
        message = dict(DIALOG, title="存档完毕", dialog_id="101-4")
        before = board(dialog=DIALOG, dialog_id="101-4")
        for screen in (before, board()):
            with tempfile.TemporaryDirectory() as d, patch.object(
                    dialogs, "wait_dialog", side_effect=[{"via":"windows"}, message]), patch.object(
                    dialogs, "is_file_dialog", return_value=True), patch.object(
                    dialogs, "answer_file_dialog", return_value=None), patch.object(
                    dialogs, "transact", side_effect=[{"ok":True}, screen,
                        {"ok":False, "error":"stale_dialog", "dispatched":False}]) as wire:
                out = dialogs.save_game(Path(d)/"test.SAV")
                self.assertFalse(out["ok"])
                self.assertIsNone(out.get("dispatched"))
                self.assertTrue({"target_guard", "expired_dialog_id"}.isdisjoint(out))
                for call in wire.call_args_list:
                    self.assertNotIn("id", call.args[0])


class RepeatedNotice(TestCase):
    @staticmethod
    def notice(token="101-4", hwnd=40700024, **fields):
        dialog = dict(title="国防大臣", text="战士已被提升为资深部队。", kind="controls",
                      via="game", options=[dict(index=0, text="确定")])
        if hwnd is not None:
            dialog["window"] = hwnd
        dialog.update(fields)
        return board(turn=56, dialog_id=token, dialog=dialog)

    def answer(self, before, *samples, settle=0, override=None, selector=None):
        request = dialogs.target(dialogs.displayed(before), **(selector or {"text":"确定"}))
        row = before["dialog"]["options"][0]
        raw = dict(ok=True, index=row["index"], text=row["text"], via="game")
        raw.update(override or {})
        with patch.object(dialogs, "transact", side_effect=[before, raw, *samples]) as wire, \
                patch.object(dialogs.time, "sleep"):
            result = dialogs.choose(request, settle_s=settle, window_action=True)
        self.assertEqual([c.args[0]["op"] for c in wire.call_args_list], ["menu", "act"] + ["menu"] * len(samples))
        self.assertIs(result["dispatched"], True)
        self.assertNotIn("expired_dialog_id", result)
        return result

    def test_same_text_needs_both_new_generation_and_new_native_window(self):
        result = self.answer(self.notice(), self.notice("101-5", 40765560))
        self.assertEqual((result["effect"], result["changed"], result["action_applied"]), ("applied", True, True))
        self.assertEqual(result["dialog_id"], "101-5")
        self.assertIs(result["requires_response"], True)
        for token in ("101-4", "101-3", "101-05", "101-9007199254740992", "102-5", "wrong"):
            with self.subTest(token=token):
                result = self.answer(self.notice(), self.notice(token, 40765560))
                self.assertEqual((result["effect"], result["changed"], result["action_applied"]),
                                 ("unchanged", False, False))
        for old, new in ((1, 1), (True, 2), (1, False), (None, 2), (1, None), (0, 2), (1, -1), (1, 2.0)):
            with self.subTest(old=old, new=new):
                if type(old) is not int or old <= 0:
                    with patch.object(dialogs, "transact", return_value=self.notice(hwnd=old)) as wire:
                        result = dialogs.choose(dict(name="respond", dialog_id="101-4", option=0), window_action=True)
                    self.assertEqual(wire.call_count, 1)
                    self.assertEqual((result["effect"], result["dispatched"]), ("blocked", False))
                    continue
                result = self.answer(self.notice(hwnd=old), self.notice("101-5", new))
                self.assertEqual((result["effect"], result["changed"], result["action_applied"]),
                                 ("unchanged", False, False))

    def test_repaint_polls_without_repeating_until_closed_or_replaced(self):
        blank = board(turn=56)
        repaint = self.notice("101-5")
        closed = self.answer(self.notice(), repaint, blank, blank, settle=2)
        self.assertEqual((closed["effect"], closed["requires_response"]), ("applied", False))
        replaced = self.answer(self.notice(), repaint, self.notice("101-6", 40765560), settle=2)
        self.assertEqual((replaced["effect"], replaced["dialog_id"]), ("applied", "101-6"))
        lost = self.answer(self.notice(), repaint, TIMEOUT, settle=2)
        self.assertEqual((lost["effect"], lost["action_applied"]), ("unknown", None))

    def test_replacement_needs_a_bound_answer_independent_of_language_and_option_count(self):
        for kind in ["controls", "list"]:
            for buttons in [["继续"], ["侦察", "防守"], ["继续", "返回", "取消"]]:
                panel = dict(kind=kind, title="T", text="Repeated", options=[
                    dict(index=i, text=text) for i, text in enumerate(buttons)])
                old = self.notice(**panel)
                again = self.notice("101-5", **panel)
                new = self.notice("101-5", 40765560, **panel)
                for selector in [dict(option=0), dict(text=buttons[0])]:
                    unchanged = self.answer(old, again, selector=selector)
                    self.assertEqual(unchanged["effect"], "unchanged")
                    self.assertNotIn("replaced_dialog_id", unchanged)
                    result = self.answer(old, new, selector=selector)
                    self.assertEqual((result["effect"], result["replaced_dialog_id"], result["dialog_id"]),
                                     ("applied", "101-4", "101-5"))

    def test_unproven_selection_or_internal_response_cannot_attest_a_replacement(self):
        old, new = self.notice(), self.notice("101-5", 40765560)
        for override in [dict(via="windows"), dict(index=1), dict(text="取消"), dict(checked=True),
                         dict(selected=True)]:
            with self.subTest(override=override):
                result = self.answer(old, new, override=override)
                self.assertNotIn("replaced_dialog_id", result)
                self.assertNotEqual(result["effect"], "applied")
        raw = dict(ok=True, via="game", index=0, text="确定")
        for invalid in (dict(raw, via=None), dict(raw, replaced_dialog_id="101-4")):
            with patch.object(dialogs, "transact", side_effect=[old, invalid]) as wire:
                result = dialogs.choose(dialogs.target(dialogs.displayed(old), option=0), window_action=True)
            self.assertEqual([c.args[0]["op"] for c in wire.call_args_list], ["menu", "act"])
            self.assertEqual(result["effect"], "unknown")
            self.assertNotIn("replaced_dialog_id", result)
        with patch.object(dialogs, "transact", side_effect=[old, raw, new]):
            answer = dialogs.choose(dialogs.target(dialogs.displayed(old), option=0))
        self.assertNotIn("replaced_dialog_id", answer)

    def test_other_dialogs_and_setup_keep_existing_change_detection(self):
        for before, after in ((self.notice(via="windows"), self.notice("101-5", via="windows")),
                              (self.notice(), self.notice("101-5", text="另一条消息")),
                              (dict(self.notice(), turn=0), dict(self.notice("101-5"), turn=0)),
                              (dict(self.notice(), in_game=False), dict(self.notice("101-5"), in_game=False))):
            result = self.answer(before, after)
            self.assertEqual(result["effect"], "applied")
            self.assertNotIn("replaced_dialog_id", result)
