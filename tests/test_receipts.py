"""Offline action receipts. Each example allows one write at most, never events."""
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
from civ2lib import commands, dialogs, receipts, setup_flow
from civ2lib.store import SessionError


def board(turn=4, **fields):
    state = dict(ok=True, in_game=True, game_pid=101, turn=turn, dialog=None, dialog_id=None,
                 city_window=None, tax_window=None)
    state.update(fields)
    return state


UNIT = dict(index=0, id=3, x=1, y=5, moves_left=3, orders=0)
CITY = dict(index=2, id=10, x=1, y=5, building=1, building_name="战士")
CIV = dict(tax_rate=4, science_rate=6, government=1)
WINDOW = dict(city=2, modal=True)
DIALOG = dict(title="确认", text="", via="game", kind="controls", window=11, options=[dict(index=0, text="确定")])
PROMPT = board(dialog=DIALOG, dialog_id="101-2")
MODAL = dict(ok=False, error="modal_open", reason="等待回答", turn=4, turn_ended=False)
BUSY = dict(ok=False, error="busy", reason="拒绝")
TIMEOUT = dict(ok=False, error="timeout")
OK = dict(ok=True)

def city_view(working=True):
    row = dict(x=1, y=5, size=1, citizens=dict(entertainers=int(not working), taxmen=0, scientists=0),
               worked_tiles=[dict(x=1, y=5, center=True)] + ([dict(x=3, y=5, center=False)] if working else []),
               unworked_tiles=[] if working else [dict(x=3, y=5, outlined=False)])
    return board(cities=[dict(CITY, size=1)], reports=dict(city_management=dict(turn=4, cities=[row])))


def labor_success(wire):
    target = {k: wire[k] for k in ("city", "x", "y", "assignment")}
    proof = dict(target, v=2, game_pid=wire["expected_pid"], turn=wire["expected_turn"],
                 input="returned", stage="done", closed=True)
    return dict(ok=True, id=wire["id"], city=wire["city"], action_path="game_resources", labor_attempt=proof)


# action, request fields, before, after
CASES = (
    ("close-city", {}, board(city_window=WINDOW, dialog_id="101-1"), board()),
    ("found-city", dict(unit=0), board(units=[UNIT], cities=[]), board(cities=[CITY])),
    ("move", dict(unit=0, x=2, y=4), board(units=[UNIT]), board(units=[dict(UNIT, x=2, y=4)])),
    ("goto", dict(unit=0, x=3, y=3), board(units=[UNIT]), board(units=[dict(UNIT, x=3, y=3)])),
    ("end-turn", {}, board(), board(5)),
    ("respond", dict(option=0, dialog_id="101-2"), PROMPT, board()),
    ("activate", dict(unit=0), board(units=[UNIT], active_unit=1, move_unit=3),
     board(units=[UNIT], active_unit=0, move_unit=3)),
    ("order", dict(unit=0, order="fortify"), board(units=[UNIT]), board(units=[dict(UNIT, orders=2)])),
    ("produce", dict(city=2, item_id=64), board(cities=[CITY]), board(cities=[dict(CITY, building=-2)])),
    ("rates", dict(tax=5, science=5), board(civ=CIV), board(civ=dict(CIV, tax_rate=5, science_rate=5))),
    ("labor", dict(city=2, x=3, y=5, assignment="entertain"), city_view(), city_view(False)),
    ("labor", dict(city=2, x=3, y=5, assignment="work"), city_view(False), city_view()),
    ("revolt", {}, board(civ=CIV), board(civ=dict(CIV, government=0))),
)


def check_writes(case, sent, request, count, *, window_action=True):
    case.assertEqual(len(sent), count)
    for wire in sent:
        expected = dict(request)
        if window_action and (request.get("name") == "labor" or
                              request.get("dialog_id") and not request.get("windows")):
            case.assertIs(type(wire["id"]), int)
            case.assertTrue(0 < wire["id"] <= 2147483647)
            case.assertNotIn("id", request)
            expected.update(id=wire["id"])
        case.assertEqual(wire, expected)


class Receipts(unittest.TestCase):
    @patch("civ2lib.receipts.time.sleep")
    def test_zero_handle_only_waits_for_a_new_verified_dialog(self, _sleep):
        opening = board(dialog_id="101-1", dialog=dict(DIALOG, window=0, title="", text="新发现"))
        page = board(dialog_id="101-2", dialog=dict(via="game", kind="controls", title="知识",
                     page_kind="pedia", text="新条目", options=[dict(index=0, text="关闭")]))
        for changed, ok in [(page, True), (PROMPT, True), (dict(page, turn=5), False),
                            (board(), False), (dict(page, dialog_id="101-1"), False),
                            (dict(page, game_pid=102), False), (dict(page, desktop_paused=True), False),
                            (dict(page, dialog=dict(page["dialog"], page_kind="other")), False), (TIMEOUT, False)]:
            tx = Mock(side_effect=[board(), dict(MODAL, dispatched=True), opening, opening, changed])
            result = receipts.execute("end-turn", {"op":"end_turn"}, 1, tx)
            self.assertEqual([v.args[0]["op"] for v in tx.call_args_list],
                             ["snapshot", "end_turn", "snapshot", "snapshot", "snapshot"])
            self.assertEqual(result["dialog_id"], "101-2" if ok else "101-1")
            self.assertFalse(result["ok"])
            self.assertEqual(result["effect"], "unknown")
            self.assertIsNone(result["action_applied"])
        for box in [dict(opening["dialog"], title="已知"), dict(opening["dialog"], window=False),
                    dict(opening["dialog"], options=[dict(index=0, text="是")])]:
            tx = Mock(side_effect=[board(), dict(MODAL, dispatched=True), dict(opening, dialog=box)])
            receipts.execute("end-turn", {"op":"end_turn"}, 1, tx)
            self.assertEqual(tx.call_count, 3)


    def run_action(self, name, args, replies, writes=1):
        command, params = commands.call_args(name, json.dumps(args))
        sequence = iter(replies)

        def transact(wire, **_):
            reply = next(sequence)
            if isinstance(reply, BaseException):
                raise reply
            return reply(wire) if callable(reply) else reply

        pipe = Mock(side_effect=transact)
        with patch.object(commands, "transact", pipe), patch.object(dialogs, "transact", pipe), \
                patch.object(commands, "live_lock", return_value=None), patch.object(dialogs.time, "sleep"):
            req, result = commands.run(command, params, 2)
        sent = [c.args[0] for c in pipe.call_args_list if c.args[0]["op"] not in ("snapshot", "menu")]
        # This unbound CLI has no match or registered respond intent.
        check_writes(self, sent, req, writes, window_action=name != "respond")
        if sent:
            self.assertEqual(req["expected_pid"], 101)
            self.assertEqual(req["expected_turn"], 4)
        return result

    def test_all_actions_applied_refused_unknown(self):
        self.assertEqual({case[0] for case in CASES}, receipts.TRACKED)
        for name, args, before, after in CASES:
            success = labor_success if name == "labor" else OK
            with self.subTest(action=name, case="applied"):
                result = self.run_action(name, args, [before, success, after, after])
                self.assertTrue(result["ok"] and result["action_applied"] and result["dispatched"])
                self.assertEqual(result["effect"], "applied")
                self.assertIs(result["requires_response"], False)
            with self.subTest(action=name, case="refused"):
                result = self.run_action(name, args, [before, BUSY])
                self.assertFalse(result["ok"] or result["action_applied"] or result["dispatched"])
                self.assertEqual((result["effect"], result["raw_error"]), ("blocked", "busy"))
            with self.subTest(action=name, case="post-read-failed"):
                result = self.run_action(name, args, [before, success, TIMEOUT])
                self.assertFalse(result["ok"])
                self.assertEqual((result["effect"], result["error"]), ("unknown", "unconfirmed"))
                self.assertIs(result["raw_ok"], True)
                self.assertIsNone(result["action_applied"])
                self.assertIsNone(result["requires_response"])
                self.assertIsNone(result.get("changed"))
            with self.subTest(action=name, case="pre-read-failed"):
                result = self.run_action(name, args, [OSError()], writes=0)
                self.assertEqual((result["effect"], result["dispatched"]), ("blocked", False))

    def test_one_worker_exact_delta_and_visible_target(self):
        args = dict(city=2, x=3, y=5, assignment="work")
        for point in (dict(x=1), dict(x=9), dict(assignment="entertain")):
            self.assertEqual(receipts.effect("labor", dict(args, **point), OK, city_view(False), city_view()), "unknown")
        for change in ("outline", "expert", "turn", "citizen", "other_city", "other_tile"):
            before, after = city_view(False), city_view()
            old = before["reports"]["city_management"]["cities"][0]
            new = after["reports"]["city_management"]["cities"][0]
            if change == "outline":
                old["unworked_tiles"][0]["outlined"] = True
            if change == "expert":
                old["citizens"].update(entertainers=0, scientists=1)
            if change == "turn":
                after["turn"] += 1
            if change == "citizen":
                new["citizens"]["entertainers"] = 1
            if change == "other_city":
                after["cities"][0]["id"] += 1
            if change == "other_tile":
                new["worked_tiles"][1]["x"] += 2
            self.assertEqual(receipts.effect("labor", args, OK, before, after), "unknown", change)
        self.assertEqual(receipts.effect("labor", args, OK, city_view(False), city_view(False)), "unchanged")

    def test_rehome_and_disband_need_the_original_unit(self):
        u = dict(UNIT, home=9)
        before = board(units=[u], cities=[CITY], active_unit=0)
        after = board(units=[dict(u, home=2)], cities=[CITY])
        self.assertEqual(receipts.effect("order", dict(unit=0, order="home"), OK, before, after), "applied")
        for field in (dict(id=9), dict(x=3), dict(home=3), dict(home=9, moves_left=0)):
            changed = dict(after, units=[dict(after["units"][0], **field)])
            self.assertNotEqual(receipts.effect("order", dict(unit=0, order="home"), OK, before, changed), "applied")
        lost = dict(OK, lost=True, index=0)
        disband = dict(unit=0, order="disband")
        self.assertEqual(receipts.effect("order", disband, MODAL, before, before), "unknown")
        self.assertEqual(receipts.effect("order", disband, lost, before, board(units=[])), "applied")
        self.assertEqual(receipts.effect("order", disband, lost, before, board(units=[dict(u,index=2)])), "unknown")

    def test_final_tax_acceptance_is_separate_from_the_news_dialog(self):
        rates = dict(CIV, lux_rate=0)
        modal = dict(MODAL, tax_accepted=True)
        before = board(civ=rates, tax_window={**rates, "max_rate": 8}, dialog_id="101-1")
        after = dict(PROMPT, civ=rates)
        for raw, expected in [(MODAL,"unknown"), (modal,"applied")]:
            r = self.run_action("rates", dict(tax=4, science=6), [before, raw, after])
            self.assertEqual(r["effect"],expected)
            self.assertTrue(r["window_resolved"] and r["requires_response"])
        for row in (dict(after,turn=5), dict(after,dialog_id="101-1"), dict(after,civ=dict(rates,lux_rate=1))):
            self.assertEqual(receipts.effect("rates",dict(tax=4,science=6),modal,before,row),"unknown")

    def test_ack_and_modal(self):
        result = self.run_action("end-turn", {}, [board(), dict(OK, turn=4, acknowledgement=True,
                                                               dispatched=False), board()])
        self.assertIs(result["turn_advanced"], False)
        self.assertFalse(result["action_applied"] or result["dispatched"])
        self.assertTrue(result["acknowledgement"])
        self.assertIsNone(result["pending_action"])
        # Compatibility with DLLs returning the previous turn without a marker.
        result = self.run_action("end-turn", {}, [board(), dict(OK, turn=4), board()])
        self.assertTrue(result["acknowledgement"])
        result = self.run_action("end-turn", {}, [board(), MODAL, dict(PROMPT, turn=5)])
        self.assertEqual((result["turn_before"], result["turn_after"]), (4, 5))
        self.assertTrue(result["turn_advanced"] and result["requires_response"] and result["action_applied"])
        self.assertIsNone(result["pending_action"])
        result = self.run_action("end-turn", {}, [board(), MODAL, PROMPT])
        self.assertIsNone(result["action_applied"])
        self.assertEqual(result["pending_action"], "end-turn")

    def test_modal_before_and_after_dispatch(self):
        pre = board(city_window=WINDOW, dialog_id="101-1")
        result = self.run_action("close-city", {"dialog_id": "101-1"}, [pre, MODAL, PROMPT])
        self.assertTrue(result["ok"] and result["action_applied"] and result["requires_response"])
        self.assertNotIn("error", result)
        self.assertNotIn("reason", result)
        self.assertEqual((result["raw_ok"], result["raw_error"], result["dialog_id"]),
                         (False, "modal_open", "101-2"))
        self.assertIsNone(result["pending_action"])
        result = self.run_action("close-city", {}, [pre, dict(MODAL, dispatched=False)])
        self.assertEqual((result["effect"], result["action_applied"]), ("blocked", False))
        result = self.run_action("move", dict(unit=0, x=2, y=4), [PROMPT], writes=0)
        self.assertEqual((result["effect"], result["error"], result["requires_response"]),
                         ("blocked", "modal_open", True))
        result = self.run_action("close-city", {"dialog_id": "101-0"}, [pre], writes=0)
        self.assertEqual(result["error"], "stale_dialog")

    def test_city_naming(self):
        pre = board(units=[UNIT], cities=[])
        naming = dict(PROMPT, cities=[], dialog={"title": "城市名", "edits": [{"text": "罗马"}]})
        result = self.run_action("found-city", {"unit": 0}, [pre, MODAL, naming])
        self.assertEqual((result["pending_action"], result["effect"]), ("found-city", "unknown"))
        self.assertTrue(result["requires_response"])
        result = self.run_action("found-city", {"unit": 0}, [pre, MODAL, dict(PROMPT, cities=[CITY])])
        self.assertTrue(result["action_applied"])

    def test_unit_loss_needs_a_native_confirmation_and_an_absent_unit(self):
        args = dict(unit=0, x=2, y=4)
        before, after = board(units=[UNIT]), board(units=[])
        for name in ("move", "goto"):
            with self.subTest(command=name, outcome="lost"):
                result = self.run_action(name, args, [before, dict(OK, lost=True, changed=True), after])
                self.assertEqual(result["effect"], "partial")
                for key in ("ok", "raw_ok", "action_applied", "dispatched", "lost"):
                    self.assertIs(result[key], True)
                self.assertIs(result["arrived"], False)
                for key in ("x", "y", "moves_left"):
                    self.assertNotIn(key, result)
            with self.subTest(command=name, outcome="missing"):
                result = self.run_action(name, args, [before, dict(OK, changed=True), after])
                self.assertEqual(result["effect"], "unknown")
                self.assertIsNone(result["arrived"])
                self.assertIsNone(result["action_applied"])
                self.assertNotIn("lost", result)
            with self.subTest(command=name, outcome="still present"):
                reply = dict(OK, changed=True, x=1, y=5, moves_left=0)
                result = self.run_action(name, args, [before, reply, board(units=[dict(UNIT, moves_left=0)])])
                self.assertEqual(result["effect"], "partial")
                self.assertIs(result["arrived"], False)
                self.assertEqual((result["x"],result["y"],result["moves_left"]), (1,5,0))
                self.assertNotIn("lost", result)

    def test_partial_movement_and_slot_reuse(self):
        pre = board(units=[UNIT], active_unit=1)
        args = dict(unit=0, x=3, y=3)
        partial = board(units=[dict(UNIT, x=2, y=4)], active_unit=0)
        result = self.run_action("goto", args, [pre, dict(OK, changed=False), partial])
        self.assertEqual((result["effect"], result["raw_changed"], result["changed"]), ("partial", False, True))
        self.assertTrue(result["action_applied"])
        self.assertFalse(result["arrived"])
        for name in ("move", "goto"):
            result = self.run_action(name, args, [pre, dict(OK, changed=True), dict(pre, active_unit=0)])
            self.assertEqual((result["effect"], result["changed"]), ("unchanged", False))
            result = self.run_action(name, args, [pre, MODAL, board(units=[dict(UNIT, id=7, x=2, y=4)])])
            self.assertIsNone(result["action_applied"])

    def test_timeout_and_process_change(self):
        for reply, after in ((TIMEOUT, board()), (OK, board(5, game_pid=202))):
            result = self.run_action("end-turn", {}, [board(), reply, after])
            self.assertEqual(result["effect"], "unknown")
            self.assertIsNone(result["action_applied"])

    def test_arrival_timeout_checks_the_current_menu_without_resending_a_turn(self):
        raw = dict(ok=True, turn=5, year=-3800, gold=5)
        prompt = dict(DIALOG, options=[dict(index=0, text="伤亡统计时间轴"), dict(index=1, text="确定")])
        menu = board(5, notice=None)
        tax = dict(max_rate=8, tax_rate=4, science_rate=6, lux_rate=0)
        for fields in [{}, dict(dialog=prompt), dict(city_window=dict(WINDOW, name="上海")), dict(tax_window=tax)]:
            view = dict(menu, **fields)
            if fields:
                view["dialog_id"] = "101-8"
            pipe = Mock(side_effect=[board(), raw, TIMEOUT, view])
            r = receipts.execute("end-turn", dict(op="end_turn"), 2, pipe)
            self.assertEqual([c.args[0]["op"] for c in pipe.call_args_list],
                             ["snapshot", "end_turn", "snapshot", "menu"])
            self.assertEqual((r["ok"],r["raw_ok"],r["dispatched"],r["turn_advanced"]), (True,)*4)
            self.assertEqual((r["effect"],r["turn_before"],r["turn_after"]), ("applied",4,5))
            self.assertIs(r["requires_response"], bool(fields))
            self.assertFalse(r["acknowledgement"])
            self.assertNotIn("checkpoint",r)
            self.assertEqual(r["turn_readback"], "menu_after_timeout")
            for key in ("dialog","city_window","tax_window","dialog_id"):
                self.assertEqual(r[key],view[key])

    def test_arrival_timeout_cannot_be_resolved_by_an_unbound_or_ambiguous_menu(self):
        menu = dict(PROMPT, turn=5, notice=None)
        for bad in [TIMEOUT,dict(menu,game_pid=102),dict(menu,turn=4),dict(menu,turn=6),dict(menu,in_game=False),
                    dict(menu,dialog_id=None),dict(menu,dialog_id="102-1"),dict(menu,dialog_id="101-0"),
                    dict(menu,dialog=None),dict(menu,dialog=dict(DIALOG,window=0)),dict(menu,desktop_paused=True),
                    dict(menu,dialog=dict(DIALOG,film_kind="other")),dict(menu,dialog=dict(DIALOG,options=[])),
                    dict(menu,dialog=None,city_window=dict(city=None,modal=True,name=None))]:
            r = self.run_action("end-turn", {}, [board(), dict(ok=True,turn=5), TIMEOUT, bad])
            self.assertEqual((r["effect"],r["error"],r["observation_error"]), ("unknown","unconfirmed","timeout"))
            self.assertIsNone(r["requires_response"])
            self.assertNotIn("turn_readback",r)
        for reply, sample in [(dict(ok=True,turn=5),board(4)),(dict(ok=True,turn=5),board(6)),
                              (dict(ok=True,turn=6),board(6)),(dict(ok=True,turn=5),board(5,game_pid=200)),
                              (dict(ok=True,turn=5),dict(ok=False,error="not_connected")),
                              (dict(ok=True,turn=5),dict(TIMEOUT,turn=4)),
                              (dict(ok=True,turn=5),dict(TIMEOUT,dialog=DIALOG)),
                              (dict(ok=True,turn=5,acknowledgement=0),TIMEOUT),
                              (dict(ok=True,turn=4),TIMEOUT),(TIMEOUT,TIMEOUT)]:
            r = self.run_action("end-turn", {}, [board(), reply, sample])
            self.assertEqual(r["effect"],"unknown")
            self.assertFalse(r["acknowledgement"])
            self.assertNotIn("turn_readback",r)
            if sample["ok"]:
                self.assertIsNone(r["turn_after"])
                self.assertIsNone(r["turn_advanced"])
        forged = self.run_action("end-turn", {}, [board(), dict(ok=True,turn=5,turn_readback="menu_after_timeout")])
        self.assertEqual((forged["effect"],forged["error"]), ("unknown","cli_fault"))
        self.assertNotIn("turn_readback", forged)

    def test_late_refusals(self):
        result = self.run_action("rates", dict(tax=5, science=5),
                                 [board(civ=CIV), dict(ok=False, error="illegal", tax_rate=4), board(civ=CIV)])
        self.assertTrue(result["dispatched"])
        self.assertEqual(result["effect"], "unchanged")
        result = self.run_action("produce", dict(city=2),
                                 [board(cities=[CITY]), dict(OK, options=[]), board(cities=[CITY])])
        self.assertEqual(result["effect"], "unchanged")

    def test_unregistered_window_is_never_a_click_target(self):
        held = dict(MODAL, dispatched=False, dialog=None, city_window=None, tax_window=None)
        result = self.run_action("end-turn", {}, [board(), held])
        self.assertTrue(result["unidentified_modal"] and result["requires_response"])
        self.assertIsNone(result.get("dialog_id"))
        self.assertEqual(result["effect"], "blocked")
        result = self.run_action("respond", {"option": 0}, [board()], writes=0)
        self.assertEqual(result["error"], "no_dialog")

    def test_window_progress_does_not_prove_a_business_effect(self):
        old = board(city_window=dict(WINDOW, name="A"), dialog_id="101-1")
        locked = dict(PROMPT, city_window=dict(modal=True, city=None, name=None))
        for new, effect, closed in [(PROMPT, "applied", True), (locked, "unknown", False)]:
            r = self.run_action("close-city", {"dialog_id": "101-1"}, [old, MODAL, new])
            self.assertEqual((r["effect"], r["window_resolved"], r["requires_response"]),
                             (effect, closed, True))
            self.assertEqual((r["dialog_id"], r["dialog"]), ("101-2", DIALOG))
        pre = board(civ=CIV, tax_window={"max_rate": 6}, dialog_id="101-1")
        for reply, tax, outcome in [(OK, 4, "applied"), (OK, 5, "unchanged"), (MODAL, 5, "unknown")]:
            args = dict(tax=tax, science=10-tax, dialog_id="101-1")
            r = self.run_action("rates", args, [pre, reply, dict(PROMPT, civ=CIV)])
            self.assertEqual((r["effect"], r["window_resolved"], r["requires_response"]),
                             (outcome, True, True))

    def test_rates_refused_cannot_be_mistaken_for_an_unknown_write(self):
        pre = board(civ=CIV, tax_window={"max_rate": 6}, dialog_id="101-8")
        args = dict(tax=7, science=3, dialog_id="101-8")
        refused = dict(ok=False, error="illegal", tax_rate=4, science_rate=6, max_rate=6)
        result = self.run_action("rates", args, [pre, refused, board(civ=CIV)])
        self.assertTrue(result["window_resolved"] and result["dispatched"])
        self.assertEqual((result["effect"], result["requires_response"]), ("unchanged", False))
        # PollRates reads the actual rates after closing. These are still
        # evidence of the outcome if the additional snapshot times out.
        result = self.run_action("rates", args, [pre, refused, TIMEOUT])
        self.assertEqual(result["effect"], "unchanged")
        self.assertFalse(result["window_resolved"])
        result = self.run_action("rates", args, [pre, dict(refused, tax_rate=5, science_rate=5), TIMEOUT])
        self.assertEqual(result["effect"], "partial")
        result = self.run_action("rates", args, [pre, dict(ok=False, error="illegal")])
        self.assertEqual(result["effect"], "blocked")
        result = self.run_action("rates", args, [pre, TIMEOUT, board(civ=CIV)])
        self.assertEqual(result["effect"], "unknown")

    def test_binding(self):
        env = dict(CIV2_EXPECTED_ID="game", CIV2_EXPECTED_INSTANCE="run", CIV2_EXPECTED_TURN="4")
        with patch.dict(os.environ, env), patch.object(commands, "require_active") as active, \
                patch.object(commands.turn_records, "act", lambda n, r, dispatch, p: dispatch()):
            active.side_effect = SessionError("wrong_game", "实例变化")
            result = self.run_action("end-turn", {}, [], writes=0)
            self.assertEqual(result["error"], "wrong_game")
            active.assert_called_once_with("game", "run")
            active.side_effect = None
            active.return_value = (None, {"game_pid": 101})
            for sample in (board(turn=5), board(game_pid=222), board(game_pid=None)):
                result = self.run_action("end-turn", {}, [sample], writes=0)
                self.assertEqual(result["error"], "wrong_game")
            result = self.run_action("end-turn", {}, [board(), OK, board(5)])
            self.assertTrue(result["turn_advanced"])


class Responses(unittest.TestCase):
    def choose(self, replies, writes=1):
        pipe = Mock(side_effect=replies)
        request = dict(op="act", name="respond", option=0, dialog_id="101-2")
        with patch.object(dialogs, "transact", pipe), patch.object(dialogs.time, "sleep"):
            result = dialogs.choose(request, settle_s=0.01, window_action=True)
        sent = [c.args[0] for c in pipe.call_args_list if c.args[0]["op"] != "menu"]
        check_writes(self, sent, request, writes)
        return result

    def test_before_and_after_read_failures(self):
        for failed in (TIMEOUT, OK, None, OSError(), dict(PROMPT, dialog_id="101-3")):
            result = self.choose([failed], writes=0)
            self.assertEqual(result["effect"], "blocked")
            self.assertIs(result["dispatched"], False)
        for post in ([TIMEOUT], [board(), TIMEOUT], [dict(PROMPT, game_pid=202)]):
            result = self.choose([PROMPT, dict(OK, dialog=None, changed=True), *post])
            self.assertIsNone(result["changed"])
            self.assertIsNone(result["action_applied"])
            self.assertNotIn("dialog", result)

    def test_file_dialog_while_windows_creates_controls(self):
        opening = dict(MODAL, dispatched=False, dialog=None)
        ready = dict(PROMPT, dialog_id="101-3", dialog=dict(title="打开", via="windows", kind="file"))
        result = self.choose([PROMPT, OK, opening, ready])
        self.assertTrue(result["ok"] and result["requires_response"])
        self.assertEqual(result["dialog_id"], "101-3")
        with patch.object(dialogs.time, "monotonic", side_effect=[0, 10]):
            result = self.choose([PROMPT, OK, opening])
        self.assertIsNone(result["changed"])
        self.assertTrue(result["requires_response"])
        self.assertEqual(result["effect"], "unknown")
        result = self.choose([opening], writes=0)
        self.assertEqual(result["effect"], "blocked")

    def test_incomplete_target_and_delayed_turn(self):
        result = self.choose([dict(PROMPT, dialog_id=None)], writes=0)
        self.assertEqual(result["effect"], "blocked")
        result = self.choose([PROMPT, OK, board(), board(5)])
        self.assertEqual((result["turn_before"], result["turn_after"], result["turn_advanced"]), (4, 5, True))

    def test_same_title_and_selection(self):
        result = self.choose([PROMPT, OK, dict(PROMPT, dialog_id="101-3", dialog=dict(DIALOG, text="下一步"))])
        self.assertTrue(result["requires_response"] and result["changed"] and result["action_applied"])
        self.assertEqual(result["dialog_id"], "101-3")
        chosen = dict(PROMPT, dialog_id="101-4", dialog=dict(DIALOG, selected=0))
        result = self.choose([PROMPT, dict(OK, selected=True, index=0), chosen])
        self.assertEqual(result["effect"], "partial")
        self.assertTrue(result["requires_response"])
        result = self.choose([PROMPT, dict(OK, selected=True, index=1), chosen])
        self.assertEqual(result["effect"], "unknown")

    def test_desktop_fallback_is_never_dispatched(self):
        for via in ("mouse", "unsupported", "unknown", None):
            result = self.choose([dict(PROMPT, dialog=dict(DIALOG, via=via))], writes=0)
            self.assertEqual((result["error"], result["effect"], result["dispatched"]),
                             ("unsupported", "blocked", False))
        result = self.choose([PROMPT, dict(OK, click={"x": 4, "y": 6})])
        self.assertEqual((result["error"], result["effect"]), ("protocol_mismatch", "unknown"))
        self.assertNotIn("click", result)

    def test_checkbox_and_dual_list_require_the_expected_change(self):
        def menu(key, **data):
            return dict(PROMPT, dialog_id=key, dialog=dict(DIALOG, options=[dict(index=0, id=4, text="X", **data)]))
        reply = dict(OK, index=0, checked=False)
        old = menu("101-2", checked=True)
        after = menu("101-3", checked=False)
        result = self.choose([old, reply, after])
        self.assertEqual(result["effect"], "partial")
        self.assertTrue(result["requires_response"] and result["changed"])
        for wrong in (menu("101-3", checked=True, disabled=False, icon=True), menu("101-3"), board()):
            result = self.choose([old, reply, wrong, wrong])
            self.assertEqual(result["effect"], "unknown")
        reply = dict(OK, index=0, selected=True, list=1)
        for page in (0, 1):
            after = menu("101-3", list=page)
            after["dialog"]["selected"] = 0
            result = self.choose([PROMPT, reply, after])
            self.assertEqual(result["effect"], "partial" if page == 1 else "unknown")

    def test_advisor_requires_an_independent_read_of_the_speaker(self):
        for selected in (0, 1, None):
            after = dict(PROMPT, dialog_id="101-3", dialog=dict(DIALOG, selected=selected))
            result = self.choose([PROMPT, dict(OK, index=0, advisor=True), after])
            self.assertEqual(result["effect"], "applied" if selected == 0 else "unknown")

    def test_palace_response_changes_exactly_one_eligible_part(self):
        original = [1, 1, 0, 1, 0, 0, 1, 1, 0, 0]
        film = dict(title="奇观", text="皇宫", via="game", kind="controls", film_kind="palace",
                    options=[dict(index=0, text="继续")])
        old = dict(PROMPT, dialog=dict(film, palace=original, scene=1))
        for part, pos, value, expect in ((7, 7, 2, True), (7, 7, 1, False), (6, 7, 2, False),
                                         (7, 7, 3, False), (10, 8, 1, True), (17, 8, 128, True),
                                         (10, 8, 3, False), (18, 8, 1, False)):
            upgraded = list(original)
            upgraded[pos] = value
            after = dict(PROMPT, dialog_id="101-3", dialog=dict(film, palace=upgraded, scene=0))
            result = self.choose([old, dict(OK, film=True, palace_part=part), after])
            self.assertEqual(result["effect"], "applied" if expect else "unknown")
        result = self.choose([old, dict(OK, film=True, palace_part=7), board(), board()])
        self.assertEqual(result["effect"], "unknown")

    def test_city_icon_is_selected_before_confirm_and_no_default_substitution(self):
        dialog = dict(title="选择城市风格", via="game", selected=3, options=[
            dict(index=0, text="确定"), dict(index=1, text="取消"),
            dict(index=2, icon=True, text="图标 1", id=0), dict(index=3, icon=True, text="图标 2", id=1)])
        self.assertEqual(setup_flow.pick(dialog, {})[0]["option"], 0)
        self.assertEqual(setup_flow.pick(dialog, {"city_style": "图标 1"})[0]["option"], 2)
        self.assertEqual(setup_flow.pick(dialog, {"city_style": "图标 2"})[0]["option"], 0)
        self.assertIsNone(setup_flow.pick(dialog, {"city_style": "图标 9"})[0])

    def test_setup_does_not_repeat_a_lost_response(self):
        dialog = dict(DIALOG, dialog_id="101-2")
        with patch.object(setup_flow, "transact", return_value=OK), \
                patch.object(setup_flow, "current_dialog", return_value=dialog), \
                patch.object(setup_flow, "choose", return_value=TIMEOUT) as choose:
            with self.assertRaises(SessionError):
                setup_flow.drive_setup({}, [])
            self.assertEqual(choose.call_count, 1)
            self.assertEqual(choose.call_args.args[0]["dialog_id"], "101-2")
