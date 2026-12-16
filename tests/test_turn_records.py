"""Run the production action, save and decision writers without a game process."""
import gzip
import hashlib
import json
import os
import unittest
from unittest.mock import patch, Mock

import test_session as fixture
import civ2library
from civ2lib import record_check, receipts, saves, store, turn_records


class TurnRecords(unittest.TestCase):
    def test_pending_window_follows_only_confirmed_pages_in_one_instance(self):
        def step(kind, rid, **fields):
            return dict(instance_id="mine", request_id=rid, kind=kind, command="respond", **fields)
        first = step("result", "a", seq=1, dialog_id="p1", requires_response=True)
        rows = [first]
        for i in (1, 2):
            rows.extend([step("intent", str(i), args=dict(dialog_id=f"p{i}")),
                         step("result", str(i), dialog_id=f"p{i+1}", requires_response=True,
                              dispatched=True, action_applied=True)])
        self.assertEqual(turn_records.pending_window(rows, [first], "mine"), "p3")
        for pos, key, value in [(0,"instance_id","other"), (1,"args",dict(dialog_id="stale")),
                                (1,"command","move"), (2,"request_id","other"), (2,"dialog_id","stale"),
                                (2,"requires_response",False), (2,"action_applied",None),
                                (2,"dispatched",False), (4,"instance_id","other")]:
            changed = [dict(r) for r in rows]
            changed[pos][key] = value
            with self.subTest(pos=pos, key=key):
                self.assertIsNone(turn_records.pending_window(changed, changed[:1], "mine"))
        self.assertIsNone(turn_records.pending_window(rows[:-1], [first], "mine"))

    def setUp(self):
        host = self.host = fixture.MatchIdentity()
        host.setUp()
        self.addCleanup(host.tearDown)
        self.path = host.folder.resolve()
        self.session = host.managed()
        self.board = fixture.recording_board(1)
        with self.game():
            saved = saves.auto_checkpoint(self.path, self.session, self.board)
        self.assertTrue(saved["verified"], saved)

    def game(self):
        return self.host.game({"ok": True, "in_game": True}, self.board)

    def plan(self, rid, **extra):
        args = dict(id=self.path.name, instance_id=self.session["instance_id"], turn=self.board["turn"],
                    source="mcp", request_id=rid, text="开拓", steps=["移动", "建城", "结束回合"])
        return civ2library.execute("write_strategy", {**args, **extra})

    def rows(self):
        files = {p.relative_to(self.path).as_posix(): p.read_bytes()
                 for p in (self.path / "agent/decisions").iterdir()}
        self.assertNotIn(b"private-token", b"".join(files.values()))
        return record_check.ordered_rows(files, self.path.name)

    def act(self, rid, dispatch, name="end-turn", source="mcp", **meta):
        def sample(payload, connect_s):
            self.assertEqual(payload["op"], "snapshot")
            return dict(self.board, lease={"id":"private-token"})
        with patch.dict(os.environ, CIV2_REQUEST_ID=rid, CIV2_DECISION=json.dumps(meta),
                        CIV2_ACTION_SOURCE=source, CIV2AGENT_LEASE="private-token"):
            return turn_records.act(name, {"expected_turn": self.board["turn"]}, dispatch, sample)

    def advance(self):
        before = self.board
        self.board = fixture.recording_board(before["turn"] + 1)
        return receipts.receipt("end-turn", {"ok":True}, before, self.board, "applied", True)

    def pause(self):
        with self.game(), patch.object(fixture.session, "game_running", side_effect=[True] + [False] * 12), \
                patch.object(fixture.session, "after_start"), patch.object(fixture.session, "quit_game",
                                                                          return_value={"ok": True}):
            code, out = fixture.run(self.host.expected("close"))
        self.assertEqual(code, 0, out)
        self.assertTrue(all(out[k] for k in ("saved", "pause_verified", "exited", "restored", "unlocked")))
        self.assertEqual(out["status"], "paused")
        self.session = self.host.saved()
        return self.session["pause"]

    def resume(self, board=None):
        with self.host.game({"ok": True, "in_game": False}, board or self.board), \
                patch.object(fixture.session, "ensure_menu"), \
                patch.object(fixture.session, "load_game", side_effect=lambda p: {"ok": True, "file": str(p)}) as load:
            code, out = fixture.run(["resume", str(self.path)])
        load.assert_called_once_with(self.path / "saves" / self.session["pause"]["save"])
        if board is not None:
            self.assertEqual((code, out["error"], out["pause_verified"]), (1, "wrong_game", False))
            return
        self.assertEqual(code, 0, out)
        self.assertNotEqual(out["instance_id"], self.session["instance_id"])
        self.assertTrue(out["pause_verified"])
        self.assertEqual(out["record_seq"], self.session["pause"]["seq"])
        self.session = self.host.saved()

    def test_two_pauses_cover_even_dispatches_with_identical_visible_state(self):
        initial = {p: p.read_bytes() for p in
                   (self.path / "saves/T0001.SAV", self.path / "snapshots/T0001.json", self.path / "turns.jsonl")}
        self.board["lease"] = {"id": "private-token"}
        for n in (1, 2):
            self.plan(f"plan-{n}")
            def move():
                return receipts.receipt("move", {"ok": True}, self.board, self.board, "unchanged", True)
            self.act(f"move-{n}", move, "move", plan_id=f"plan-{n}", step=1)
            receipt = self.pause()
            self.assertEqual((receipt["seq"], receipt["hash"]), (3*n, self.rows()[-1]["hash"]))
            if n == 1:
                self.assertEqual(receipt["save"], "P0001.SAV")
            else:
                self.assertRegex(receipt["save"], r"^P0001-[a-f0-9]{8}\.SAV$")
            raw = (self.path / receipt["snapshot"]).read_bytes()
            self.assertEqual(receipt["sha256"], hashlib.sha256(raw).hexdigest())
            self.assertNotIn(b"private-token", gzip.decompress(raw))
            self.assertEqual({p: p.read_bytes() for p in initial}, initial)
            initial[self.path / receipt["snapshot"]] = raw
            initial[self.path / "saves" / receipt["save"]] = fixture.native(1)
            self.resume()
            send = Mock()
            self.assertFalse(self.act("stale", send, "move", plan_id=f"plan-{n}", step=1)["dispatched"])
            send.assert_not_called()
        # No intervening write, so the same file is still the best progress.
        self.assertEqual(self.pause()["save"], receipt["save"])

    def test_changed_or_missing_pause_evidence_stops_before_launch(self):
        self.board["civ"]["gold"] += 1
        receipt = self.pause()
        self.assertEqual(receipt["save"], "P0001.SAV")
        with patch.object(fixture.session, "ensure_menu") as start, patch.object(fixture.session, "load_game") as load, \
                self.host.game({"ok": True, "in_game": False}):
            for target in (self.path / receipt["snapshot"], self.path / "saves" / receipt["save"]):
                contents = target.read_bytes()
                target.write_bytes(contents[:-1])
                self.assertEqual(fixture.run(["resume", str(self.path)])[1]["error"], "game_fault")
                target.unlink()
                self.assertEqual(fixture.run(["resume", str(self.path)])[1]["error"], "game_fault")
                target.write_bytes(contents)
            for change in (dict(pause=None), dict(latest_save="T0001.SAV"),
                           dict(pause=dict(receipt, seq=1)), dict(saved_hash="bad")):
                store.save(self.path, dict(self.session, **change))
                self.assertEqual(fixture.run(["resume", str(self.path)])[1]["error"], "game_fault")
            start.assert_not_called()
            load.assert_not_called()
            self.assertIsNone(store.live_lock())

    def test_reload_checks_ids_home_selection_and_movement_divisor(self):
        self.board.update(cities=[dict(index=2, id=10), dict(index=4, id=20)],
                          units=[dict(index=4, id=1, home=4), dict(index=7, id=2, home=None)], active_unit=4)
        self.pause()
        remapped = dict(self.board, cities=[dict(index=0, id=30), dict(index=1, id=40)],
                        units=[dict(index=0, id=90, home=1), dict(index=2, id=91, home=None)], active_unit=0)
        with self.assertRaises(ValueError):
            saves.continuation_state(dict(remapped, cities=[dict(index=0, id=1), dict(index=1, id=1)]))
        for wrong in (dict(remapped, active_unit=2), dict(remapped, move_unit=2),
                      dict(remapped, units=[dict(index=0, id=90, home=0), remapped["units"][1]])):
            self.assertNotEqual(saves.continuation_state(wrong), saves.paused_board(self.path, self.session))
        self.board = remapped
        self.resume()
        self.pause()
        self.resume(dict(remapped, active_unit=2))
        self.assertEqual(self.host.saved()["status"], "resuming")
        send = Mock()
        self.assertFalse(self.act("wrong", send)["dispatched"])
        send.assert_not_called()

    def test_pause_refuses_a_busy_or_unconfirmed_writer(self):
        with self.game(), patch.object(fixture.session, "game_running", return_value=True), \
                patch.object(fixture.session, "quit_game") as quit_game:
            with turn_records.locked(self.path, self.session):
                self.assertEqual(fixture.run(self.host.expected("close"))[1]["error"], "busy")
            send = Mock(side_effect=OSError("lost"))
            self.assertEqual(self.act("uncertain", send)["effect"], "unknown")
            self.assertFalse(self.act("new-id", send)["dispatched"])
            send.assert_called_once()
            self.assertEqual(fixture.run(self.host.expected("close"))[1]["error"], "record_error")
            self.assertTrue(store.live_lock())
            quit_game.assert_not_called()

    def test_recover_exit_after_verified_pause_does_not_repeat_save(self):
        with self.game(), patch.object(fixture.session, "game_running", return_value=True), \
                patch.object(fixture.session, "after_start"), patch.object(fixture.session, "quit_game",
                                                                          return_value={"ok": False}):
            code, out = fixture.run(self.host.expected("close"))
        self.assertEqual((code, out["saved"], out["unlocked"]), (1, True, False))
        self.assertEqual(self.host.saved()["status"], "closing")
        with self.host.game({"ok": False, "error": "not_connected"}), \
                patch.object(fixture.session, "game_running", return_value=False), \
                patch.object(saves, "save_game") as save:
            code, out = fixture.run(self.host.expected("recover-exited"))
            save.assert_not_called()
        self.assertEqual((code, out["status"], out["latest_save"]), (0, "paused", "T0001.SAV"))
        self.assertTrue(out["pause_verified"])

    def test_verified_pause_survives_a_crash_just_before_unlock(self):
        lock = store.live_lock()
        self.pause()
        store.write_json(store.lock_path(), lock)
        with self.host.game({"ok": False, "error": "not_connected"}), \
                patch.object(fixture.session, "game_running", return_value=False):
            code, out = fixture.run(self.host.expected("recover-exited"))
        self.assertEqual((code, out["status"], out["unlocked"]), (0, "paused", True))
        self.assertTrue(out["pause_verified"])

    def test_trusted_restore_with_a_broken_latest_save_does_not_claim_progress(self):
        (self.path / "saves/T0001.SAV").unlink()
        with self.host.game({"ok": False, "error": "not_connected"}), \
                patch.object(fixture.session, "game_running", return_value=False):
            code, out = fixture.run(self.host.expected("recover-exited"))
        self.assertEqual((code, out["status"], out["unlocked"]), (0, "interrupted", True))
        self.assertEqual((out["progress_gap"], out["restored"], out["latest_save"]), (True, True, None))
        self.assertEqual(self.host.saved()["latest_save"], "T0001.SAV")

    def test_future_decision_stops_plans_and_dispatch_before_save(self):
        with turn_records.locked(self.path, self.session) as log:
            log.add("plan", "mcp", 2, "future", plan_id="future", text="向北", steps=["向北"])
        send = Mock()
        result = self.act("new", send)
        self.assertEqual((result["error"], result["dispatched"]), ("wrong_game", False))
        with self.assertRaises(store.SessionError):
            self.plan("old")
        send.assert_not_called()

    def test_five_advances_and_three_confirmations(self):
        for turn in range(1, 6):
            rid = f"plan-{turn}"
            self.assertEqual(self.plan(rid)["plan_id"], rid)
            if turn >= 3:
                ack = lambda: receipts.receipt("end-turn", {"ok":True}, self.board, self.board,
                                               "unchanged", False, acknowledgement=True)
                self.assertFalse(self.act("ack-"+rid, ack, decision="核实上回合")["dispatched"])
            def send():
                self.assertEqual(self.rows()[-1]["kind"], "intent")
                return self.advance()
            with self.host.game({"ok":True,"in_game":True}, fixture.recording_board(turn+1)):
                out = self.act("act-"+rid, send, plan_id=rid, step=3)
            self.assertTrue(out["checkpoint"]["verified"], out)
            self.assertEqual(out["record_seq"], len(self.rows()))
        results = [r for r in self.rows() if r["kind"] == "result"]
        self.assertEqual([r["confirms"] for r in results if r["acknowledgement"]],
                         ["act-plan-2", "act-plan-3", "act-plan-4"])
        self.assertEqual(sum(r["dispatched"] for r in results), 5)
        self.assertEqual(len(list((self.path / "saves").glob("T*.SAV"))), 6)
        self.assertEqual(len(list((self.path / "snapshots").iterdir())), 6)
        self.assertEqual(len(list((self.path / "agent/strategy").iterdir())), 5)

    def test_change_skip_cancel_and_stale_plan(self):
        self.plan("old")
        self.plan("new", text="先建城", steps=["建城"], skipped=[1], cancelled=[3], reason="就地建城")
        self.assertEqual((self.path / "agent/strategy/T0001.md").read_text(encoding="utf-8"), "先建城")
        self.assertEqual(self.rows()[1]["replaces"], "old")
        send = Mock()
        for key, step in (("old", 1), ("new", 0), ("new", 2)):
            self.assertFalse(self.act("action", send, plan_id=key, step=step)["dispatched"])
        send.assert_not_called()
        self.assertEqual(len(self.rows()), 2)

    def test_page_and_cli_do_not_inherit_agent_intent(self):
        self.plan("active")
        for source in ("page", "cli"):
            def move():
                return receipts.receipt("move", {"ok":True}, self.board, self.board, "applied", True)
            result = self.act(source, move, "move", source=source, plan_id="active", step=1,
                              decision="private-token")
            self.assertTrue(result["dispatched"])
            row = self.rows()[-2]
            self.assertEqual(row["source"], source)
            self.assertFalse({"decision", "step", "plan_id"} & row.keys())

    def test_modal_before_first_stable_sample(self):
        self.board = dict(fixture.recording_board(2), dialog={"title":"科技", "options":["文字"]}, dialog_id="d")
        def answer():
            before = self.board
            self.board = fixture.recording_board(2)
            return receipts.receipt("respond", {"ok":True}, before, self.board, "applied", True)
        with self.host.game({"ok":True, "in_game":True}, fixture.recording_board(2)):
            result = self.act("early", answer, name="respond", decision="研究文字")
        self.assertTrue(result["checkpoint"]["verified"])
        self.assertEqual(self.rows()[0]["snapshot"]["dialog"]["title"], "科技")
        self.assertTrue(self.rows()[0]["snapshot"]["tiles"])

    def test_lost_reply_cannot_be_reported_as_a_refusal_or_retried(self):
        send = Mock(side_effect=OSError("lost reply"))
        out = self.act("once", send, decision="结束")
        self.assertEqual(out["effect"], "unknown")
        self.assertIsNone(out["dispatched"])
        self.assertFalse(self.act("once", send, decision="结束")["dispatched"])
        send.assert_called_once()
        self.assertEqual(self.rows()[-1]["effect"], "unknown")

    def test_unknown_result_blocks_handoff_until_followup_or_confirmation(self):
        with turn_records.locked(self.path, self.session) as log:
            def attempt(rid, command, turn, **result):
                log.add("intent", "mcp", turn, rid, command=command, args={})
                turn_records._evidence(log, "mcp", turn, rid, dict(command=command, **result))

            def check_pending(*expected):
                # Older manifests count unmatched intents only, even when the
                # existing result still needs follow-up before handing off.
                self.assertEqual(record_check.validate(log.files, self.path.name)["pending"], 0)
                rows = record_check.ordered_rows(log.files, self.path.name)
                actual = record_check.unresolved(rows)
                self.assertEqual([row["request_id"] for row in actual], list(expected))
                self.assertEqual(turn_records.check_position(rows, self.session, 2)[2], actual)

            attempt("open", "move", 1, dispatched=True, effect="unknown", requires_response=True)
            check_pending("open")
            attempt("blocked", "respond", 1, dispatched=False, effect="blocked")
            check_pending("open")
            attempt("answer", "respond", 1, dispatched=True, effect="applied", window_resolved=True)
            check_pending()
            attempt("next", "end-turn", 1, dispatched=True, effect="unknown")
            check_pending("next")
            attempt("ack", "end-turn", 2, dispatched=False, effect="unchanged", acknowledgement=True)
            check_pending()
            attempt("lost", "move", 2, dispatched=None, effect="unknown")
            check_pending("lost")

    def test_intent_failure_stops_dispatch_and_response_failure_keeps_result(self):
        send = Mock(return_value=receipts.receipt("move", {"ok":True}, self.board, self.board, "applied", True))
        with patch.object(turn_records, "_replace", side_effect=OSError("disk full")):
            self.assertFalse(self.act("a", send)["dispatched"])
        send.assert_not_called()
        with patch.object(turn_records, "_evidence", side_effect=OSError("disk full")):
            result = self.act("b", send)
        self.assertTrue(result["dispatched"])
        self.assertEqual(result["record_error"], "result_unverified")
        self.assertEqual([r["kind"] for r in self.rows()], ["intent"])
        send.assert_called_once()

    def test_recover_interrupted_head_without_replaying_operation(self):
        replace = turn_records._replace
        def interrupt(path, data, stage):
            if path.name == "head.json":
                raise OSError("interrupted")
            replace(path, data, stage)
        with patch.object(turn_records, "_replace", interrupt):
            with self.assertRaises(OSError):
                self.plan("old")
        self.plan("new")
        self.assertEqual([r["plan_id"] for r in self.rows()], ["old", "new"])

    def test_partial_plan_publishes_both_views_on_close(self):
        replace = turn_records._replace
        def interrupt(path, data, stage):
            if path.name == "strategy.md":
                raise OSError("interrupted")
            replace(path, data, stage)
        with patch.object(turn_records, "_replace", interrupt):
            with self.assertRaises(OSError):
                self.plan("plan")
        result = {}
        turn_records.finish(self.path, self.session, result)
        self.assertEqual(result["record_seq"], 1)
        for rel in ("strategy/T0001.md", "strategy.md"):
            self.assertEqual((self.path / "agent" / rel).read_text(encoding="utf-8"), self.rows()[0]["text"])

    def test_close_flushes_interrupted_result_and_keeps_unproven_dispatch_unknown(self):
        replace = turn_records._replace
        send = Mock(return_value=receipts.receipt("move", {"ok":True}, self.board, self.board, "applied", True))
        def interrupt(path, data, stage):
            if path.name == "head.json" and json.loads(data)["seq"] == 2:
                raise OSError("interrupted")
            replace(path, data, stage)
        with patch.object(turn_records, "_replace", interrupt):
            result = self.act("A", send, name="move")
        self.assertTrue(result["dispatched"])
        self.assertEqual(result["record_error"], "result_unverified")
        close = {}
        turn_records.finish(self.path, self.session, close)
        self.assertEqual(close, {"record_seq": 2})
        self.assertEqual(self.rows()[-1]["request_id"], "A")
        send.assert_called_once()
        with patch.object(turn_records, "_evidence", side_effect=OSError("disk full")):
            self.act("B", send, name="move")
        turn_records.finish(self.path, self.session, close)
        self.assertEqual(close["pending_records"], 1)
        self.assertEqual(self.rows()[-1]["kind"], "intent")

    def test_unconfirmed_end_does_not_confirm_an_older_dispatch(self):
        with self.host.game({"ok":True, "in_game":True}, fixture.recording_board(2)):
            self.act("A", self.advance)
        self.act("B", Mock(side_effect=OSError("timeout")))
        ack = lambda: receipts.receipt("end-turn", {"ok":True}, self.board, self.board,
                                       "unchanged", False, acknowledgement=True)
        self.act("C", ack)
        self.assertNotIn("confirms", self.rows()[-1])

    def test_reload_requires_new_plan_and_keeps_order(self):
        self.plan("before")
        store.lock_path().unlink()
        self.session = self.host.saved()
        store.take_lock(self.path, self.session)
        store.save(self.path, self.session)
        send = Mock()
        self.assertFalse(self.act("x", send, plan_id="before", step=1)["dispatched"])
        send.assert_not_called()
        self.plan("after")
        rows = self.rows()
        self.assertNotEqual(rows[0]["instance_id"], rows[1]["instance_id"])
        self.assertEqual(rows[1]["seq"], 2)
