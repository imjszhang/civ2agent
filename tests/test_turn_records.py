"""Run the production action, save and decision writers without a game process."""
import json
import os
import unittest
from unittest.mock import patch, Mock

import test_session as fixture
import civ2library
from civ2lib import record_check, receipts, saves, store, turn_records


class TurnRecords(unittest.TestCase):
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
