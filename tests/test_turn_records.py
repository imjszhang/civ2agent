"""Run the production action, save and execution writers without a game process."""
import gzip
import hashlib
import json
import os
import unittest
from unittest.mock import patch, Mock

import test_session as fixture
from civ2lib import commands, dialogs, modal, record_check, receipts, saves, store, turn_records


class TurnRecords(unittest.TestCase):
    def new_prompt(self, n):
        return dict(fixture.recording_board(1), dialog=dict(fixture.dialog("通知"+str(n)), window=100+n),
                    dialog_id=f"4242-{n}")

    def make_debt(self, tracked=False):
        self.session["record_mode"] = "managed"
        fixture.session.save(self.path, self.session)
        def unknown():
            before, self.board = self.board, self.new_prompt(1)
            return receipts.receipt("end-turn", {"ok": False, "error": "modal_open"},
                                    before, self.board, "unknown", True)
        with patch.dict(os.environ, CIV2_ACTION_DIGEST="a"*64):
            self.assertEqual(self.act("original", unknown, tracked=tracked)["record_seq"], 2)
        with turn_records.locked(self.path, self.session) as log:
            row = log.rows[-1]
        return dict(id=self.session["id"], instance_id=self.session["instance_id"], game_pid=4242, turn=1,
                    request="original", seq=2, hash=row["hash"], action="a"*64, latest="original",
                    head=2, tail=row["hash"], reply="notice", source="mcp", target=modal.prompt(self.new_prompt(3),4242))

    def respond(self, proof, dispatch, **options):
        source = proof.get("source", "mcp")
        req = dict(expected_turn=1, expected_pid=4242, dialog_id="4242-3", option=0, **options)
        with patch.dict(os.environ, CIV2_REQUEST_ID="notice", CIV2_ACTION_SOURCE=source,
                        CIV2_ACTION_DIGEST="b"*64, CIV2_WINDOW_PROOF=json.dumps(proof)):
            return turn_records.act("respond", req, dispatch, lambda *a, **kw: self.board.copy())

    def tracked_debt(self):
        proof = self.make_debt(tracked=True)
        progress = dict(ok=True, turn_key=record_check.turn_key(proof["instance_id"], "original"),
                        game_pid=4242, from_turn=1, turn=2, arrived=True, ready=True, input="menu", confirmations=1)
        return dict(proof, window=None), progress

    def confirm(self, proof, *values):
        pipe = Mock(side_effect=values)
        with patch.dict(os.environ, CIV2AGENT_LEASE="private-token"):
            result = turn_records.confirm_turn(self.path, self.session, 2, proof, "probe", pipe)
        self.assertEqual([c.args[0]["op"] for c in pipe.call_args_list], ["turn_status", "snapshot", "turn_status"])
        return result

    def test_late_arrival_is_one_atomic_append_without_input_or_save(self):
        proof, status = self.tracked_debt()
        old = (self.path/"executions"/"T0001.jsonl").read_bytes()
        result = self.confirm(proof, status, fixture.recording_board(2), status)
        self.assertEqual((result["dispatched"], result["turn"], result["record_seq"]), (False, 2, 3))
        self.assertEqual((self.path/"executions"/"T0001.jsonl").read_bytes(), old)
        self.assertFalse((self.path/"saves"/"T0002.SAV").exists())
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual([r["kind"] for r in log.rows], ["intent", "result", "arrival"])
            self.assertEqual(log.rows[1]["effect"], "unknown")
            self.assertEqual(log.rows[2]["confirmed_by"], "probe")
            self.assertEqual(record_check.unresolved(log.rows), [])
            with self.assertRaisesRegex(ValueError, "repeated end-turn"):
                repeated = dict(log.rows[0], request_id="other", seq=3,
                                turn_key=record_check.turn_key(proof["instance_id"], "other"))
                record_check._links(log.rows[:2] + [repeated])
            for change in (dict(confirmed_by="original"), dict(turn=3), dict(request_id="missing"),
                           dict(turn_proof={**log.rows[2]["turn_proof"], "input":"enter"})):
                with self.assertRaises(ValueError):
                    record_check._links(log.rows[:2]+[dict(log.rows[2], **change)])
        with self.assertRaises(ValueError):
            self.confirm(proof)
        expected = [str(4242), str(result["record_seq"]), result["record_hash"]]
        with self.host.game(dict(ok=True,in_game=True),fixture.recording_board(2)):
            cmd = fixture.session.cmd_checkpoint
            args = fixture.session.argparse.Namespace(expected_turn=2, expected_id=proof["id"],
                expected_instance=proof["instance_id"], settle_pending=expected)
            with patch.dict(os.environ):
                self.assertTrue(cmd(args)["verified"])
                with self.assertRaises(store.SessionError):
                    cmd(args)

    def test_late_arrival_after_a_proven_guard_refusal(self):
        proof, status = self.tracked_debt()
        proof.update(target=modal.prompt(self.board, 4242))
        self.board = fixture.recording_board(1)
        req = dict(expected_turn=1, expected_pid=4242, dialog_id="4242-1", option=0)
        send = Mock(side_effect=AssertionError("must not dispatch"))
        with patch.dict(os.environ, CIV2_REQUEST_ID="notice", CIV2_ACTION_SOURCE="mcp",
                        CIV2_ACTION_DIGEST="b"*64, CIV2_WINDOW_PROOF=json.dumps(proof)):
            refusal = turn_records.act("respond", req, send, lambda *a, **kw: self.board.copy())
        self.assertEqual(refusal.get("record_seq"), 4, refusal)
        self.assertFalse(refusal["dispatched"])
        send.assert_not_called()
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual([r["request_id"] for r in record_check.unresolved(log.rows)], ["original"])
            proof.update(head=4, latest="notice", tail=log.rows[-1]["hash"])
        self.assertEqual(self.confirm(proof, status, fixture.recording_board(2), status)["record_seq"], 5)
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual([r["kind"] for r in log.rows], ["intent","result","intent","result","arrival"])
            self.assertFalse(record_check.unresolved(log.rows))
            # Validate the actual archive step rather than trusting the host.
            import civ2lifecycle as local
            step = dict(proof, request_id="probe", dialog_id=None, record_hash=log.rows[-1]["hash"], prev=proof["tail"])
            local._verify_turn(log.rows, step, 5, "managed", log.session)
            for changes in (dict(prev="x"), dict(request_id="original"), dict(seq=4), dict(game_pid=1)):
                with self.assertRaises(ValueError):
                    local._verify_turn(log.rows, dict(step, **changes), 5, "managed", log.session)

    def test_same_text_successor_keeps_original_end_turn_pending_until_native_arrival(self):
        proof, status = self.tracked_debt()
        second = self.new_prompt(2)
        second["dialog"]["title"] = self.board["dialog"]["title"]
        for n, after in enumerate((second, self.new_prompt(3)), 1):
            rid = f"answer-{n}"
            proof.update(target=modal.prompt(self.board, 4242), reply=rid)
            choice = {"option": 0} if n == 1 else {"text": "确定"}
            req = dialogs.target(dialogs.displayed(self.board), **choice)
            req.update(expected_pid=4242, expected_turn=1)
            raw = dict(ok=True, index=0, text="确定", via="game")
            with patch.dict(os.environ, CIV2_REQUEST_ID=rid, CIV2_ACTION_SOURCE="mcp",
                            CIV2_ACTION_DIGEST=str(n)*64, CIV2_WINDOW_PROOF=json.dumps(proof)), \
                    patch.object(dialogs, "transact", side_effect=[self.board, raw, after]) as wire:
                result = turn_records.act("respond", req, lambda: dialogs.choose(req, window_action=True),
                                          lambda *a, **kw: self.board.copy())
            self.assertEqual([c.args[0]["op"] for c in wire.call_args_list], ["menu", "act", "menu"])
            self.assertEqual(result["effect"], "applied")
            self.assertEqual(result.get("replaced_dialog_id"), "4242-1" if n == 1 else None)
            self.assertEqual(result["dialog_id"], after["dialog_id"])
            self.board = after
            with turn_records.locked(self.path, self.session) as log:
                self.assertEqual([r["request_id"] for r in record_check.unresolved(log.rows)], ["original"])
                self.assertNotIn("replaced_dialog_id", log.rows[-1])
                self.assertEqual(modal.replay(log.rows, proof), (modal.prompt(after, 4242), rid, False))
                proof.update(head=len(log.rows), latest=rid, tail=log.rows[-1]["hash"])
        # The last, different notification disappears without a third reply.
        confirmed = self.confirm(proof, status, fixture.recording_board(2), status)
        self.assertEqual((confirmed["record_seq"], confirmed["dispatched"]), (7, False))
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual([r["kind"] for r in log.rows], ["intent", "result"]*3 + ["arrival"])
            self.assertEqual(log.rows[1]["effect"], "unknown")
            self.assertEqual(record_check.unresolved(log.rows), [])
            import civ2lifecycle as local
            step = dict(proof, request_id="probe", dialog_id=None, record_hash=log.rows[-1]["hash"], prev=proof["tail"])
            local._verify_turn(log.rows, step, 7, "managed", log.session)

    def test_late_arrival_does_not_answer_a_new_dialog(self):
        proof, status = self.tracked_debt()
        screen = dict(self.new_prompt(3), turn=2)
        status.update(ready=False)
        result = self.confirm(dict(proof, window=screen["dialog_id"]), status, screen, status)
        self.assertEqual(result["observed_dialog_id"], "4242-3")
        self.assertNotIn("checkpoint", result)

    def test_late_arrival_refuses_conflicting_or_incomplete_evidence(self):
        proof, status = self.tracked_debt()
        board = fixture.recording_board(2)
        for change in (dict(head=4), dict(hash="a"*64), dict(game_pid=2), dict(request="wrong"),
                       dict(instance_id="another"), dict(latest="other"), dict(window="4242-2")):
            with self.assertRaises(ValueError, msg=change):
                self.confirm(dict(proof, **change), status, board, status)
        for change in (dict(arrived=False), dict(ready=False), dict(ready=1), dict(turn=1), dict(turn=3),
                       dict(game_pid=1), dict(turn_key="b"*32), dict(confirmations=2), dict(source="cached")):
            with self.assertRaises(ValueError, msg=change):
                self.confirm(proof, status, board, dict(status, **change))
        for change in (dict(turn=1), dict(turn=3), dict(human_turn=False), dict(desktop_paused=True),
                       dict(game_pid=2), dict(background=False), dict(unidentified_modal=True)):
            with self.assertRaises(ValueError, msg=change):
                self.confirm(proof, status, dict(board, **change), status)
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual(len(log.rows), 2)
            self.assertEqual(record_check.unresolved(log.rows), log.rows[1:])

    def test_saved_turn_superseded_notification_requires_both_witnesses(self):
        proof = self.make_debt()
        self.board = self.new_prompt(3)
        advance = Mock(side_effect=self.advance)
        for edit in (dict(tail="f"*64),dict(head=3),dict(seq=1),dict(turn=2),dict(game_pid=1),dict(action="f"*64),
                     dict(instance_id="f"*32),dict(request="other"),dict(latest="other"),dict(reply="other"),
                     dict(target=modal.prompt(self.new_prompt(2),4242)),dict(source="page",option=1)):
            result = self.respond(dict(proof, **edit), advance)
            self.assertFalse(result["dispatched"], edit)
            self.assertNotIn("record_seq", result)
        self.board["dialog"]["text"] = "不同"
        self.assertFalse(self.respond(proof, advance)["dispatched"])
        self.board = self.new_prompt(3)
        self.board["dialog"]["options"].append(dict(index=1,text="取消"))
        page = dict(proof, source="page",option=0,target=modal.prompt(self.board,4242))
        self.assertFalse(self.respond(page, advance)["dispatched"])
        advance.assert_not_called()
        self.board = self.new_prompt(3)
        def acknowledge():
            before = self.board.copy()
            self.board.update(fixture.recording_board(2))
            return receipts.receipt("respond", {"ok":True}, before, self.board, "applied", True)
        sent = Mock(side_effect=acknowledge)
        with self.game():
            result = self.respond(dict(proof,source="page",option=0), sent)
        self.assertEqual(result["record_seq"],6,result)
        self.assertTrue(result["checkpoint"]["verified"],result["checkpoint"])
        sent.assert_called_once()
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual([r["kind"] for r in log.rows],["intent","result","intent","result","arrival","resolution"])
            self.assertFalse(record_check.unresolved(log.rows))
            self.assertEqual(log.rows[1]["effect"], "unknown")
            self.assertEqual(log.rows[-1]["effect"], "unknown")
            self.assertEqual(modal.replay(log.rows, proof, final_turn=2)[1:], ("notice",True))
        self.assertFalse(self.respond(proof, sent)["dispatched"])
        sent.assert_called_once()

    def test_authorized_single_page_confirmation_does_not_inherit_the_previous_handle(self):
        proof = self.make_debt()
        page = dict(title="文明百科", text="书写", kind="controls", via="game", page_kind="pedia",
                    options=[dict(index=0, text="关闭")])
        self.board = dict(self.new_prompt(3), dialog=page)
        target = modal.prompt(self.board, 4242)
        self.assertNotIn("handle", target)
        proof.update(target=target, source="page", option=0)

        def acknowledge():
            before = self.board.copy()
            self.board.update(fixture.recording_board(2))
            return receipts.receipt("respond", {"ok":True}, before, self.board, "applied", True)

        sent = Mock(side_effect=acknowledge)
        for edit in [dict(text="其他内容"), dict(window=100), dict(page_kind=None), dict(edits=[]),
                     dict(options=[dict(index=0, text="关闭"), dict(index=1, text="选择")])]:
            self.board["dialog"] = dict(page, **edit)
            self.assertFalse(self.respond(proof, sent)["dispatched"])
        self.board["dialog"] = page
        self.assertFalse(self.respond(dict(proof, option=1), sent)["dispatched"])
        self.assertFalse(self.respond(proof, sent, text="关闭")["dispatched"])
        sent.assert_not_called()
        with self.game():
            result = self.respond(proof, sent)
        self.assertTrue(result["checkpoint"]["verified"], result["checkpoint"])
        sent.assert_called_once()
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual(modal.replay(log.rows, proof, final_turn=2)[1:], ("notice", True))
            self.assertFalse(record_check.unresolved(log.rows))
            self.assertEqual(log.rows[1]["effect"], "unknown")

    def test_saved_turn_guard_retains_debt_after_an_expired_reply(self):
        proof = self.make_debt()
        self.board = self.new_prompt(4)
        dispatch = Mock()
        result = self.respond(proof, dispatch)
        self.assertEqual(result.get("expired_dialog_id"), "4242-3",result)
        self.assertFalse(result["dispatched"])
        dispatch.assert_not_called()
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual(len(log.rows),4)
            self.assertEqual(record_check.unresolved(log.rows),[log.rows[1]])
            floor,last,page = modal.replay(log.rows,proof)
            self.assertEqual((floor["id"],last,page),("4242-4","notice",False))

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

    def rows(self):
        files = {p.relative_to(self.path).as_posix(): p.read_bytes()
                 for p in (self.path / "executions").iterdir()}
        self.assertNotIn(b"private-token", b"".join(files.values()))
        return record_check.ordered_rows(files, self.path.name, mode="generic")

    def act(self, rid, dispatch, name="end-turn", source="mcp", tracked=False):
        def sample(payload, connect_s):
            self.assertEqual(payload["op"], "snapshot")
            return dict(self.board, lease={"id":"private-token"})
        with patch.dict(os.environ, CIV2_REQUEST_ID=rid,
                        CIV2_ACTION_SOURCE=source, CIV2AGENT_LEASE="private-token"):
            request = {"expected_turn": self.board["turn"]}
            if tracked:
                request["op"] = "end_turn"
            return turn_records.act(name, request, dispatch, sample)

    def advance(self):
        before = self.board
        self.board = fixture.recording_board(before["turn"] + 1)
        return receipts.receipt("end-turn", {"ok":True}, before, self.board, "applied", True)

    def test_window_expiry_every_read_guard_records_one_pair_and_never_dispatches(self):
        self.session["record_mode"] = "managed"
        fixture.session.save(self.path, self.session)
        def arrive():
            before = self.board
            self.board = dict(fixture.recording_board(2), dialog=fixture.dialog("报告"), dialog_id="4242-1")
            return receipts.receipt("end-turn", {"ok": True}, before, self.board, "applied", True)
        with patch.dict(os.environ, CIV2_ACTION_DIGEST="a"*64):
            self.assertEqual(self.act("advance", arrive)["checkpoint"]["error"], "modal_open")
        seq = 3
        for stage in range(4):  # initial menu, small snapshot, full snapshot, final menu
            for replacement in [False, True]:
                rid = f"stale-{stage}-{replacement}"
                new = fixture.recording_board(2)
                if replacement:
                    new.update(dialog=fixture.dialog("研究"), dialog_id="4242-2")
                seen = []
                def sample(payload, connect_s):
                    self.assertIn(payload["op"], ("snapshot", "menu"))
                    seen.append(payload["op"])
                    return (self.board if len(seen) <= stage else new).copy()
                with self.subTest(stage=stage, replacement=replacement), patch.dict(
                        os.environ, CIV2_REQUEST_ID=rid, CIV2_ACTION_SOURCE="mcp", CIV2_EXPECTED_TURN="2",
                        CIV2_EXPECTED_ID=self.session["id"], CIV2_EXPECTED_INSTANCE=self.session["instance_id"],
                        CIV2_ACTION_DIGEST="b"*64), patch.object(commands, "transact", sample), \
                        patch.object(dialogs, "transact", sample):
                    _, out = commands.run(*commands.call_args("respond", '{"text":"确定","dialog_id":"4242-1"}'), 1)
                    seq += 2
                    self.assertEqual(out.get("record_seq"), seq, out)
                    self.assertEqual(out["expired_dialog_id"], "4242-1")
                    self.assertEqual(out["dialog_id"], new["dialog_id"])
                    self.assertEqual(out["error"], "stale_dialog")
                    self.assertEqual(out["effect"], "blocked")
                    self.assertIs(out["dispatched"], False)
                    self.assertIs(out["action_applied"], False)
                    self.assertIs(out["acknowledgement"], False)
                    self.assertEqual(seen, ["menu","snapshot","snapshot"] + ["menu"]*(stage == 3))
                    files = {p.relative_to(self.path).as_posix(): p.read_bytes() for p in (self.path/"executions").iterdir()}
                    rows = record_check.ordered_rows(files, self.path.name, mode="managed")
                    intent, result = rows[-2:]
                    self.assertEqual((intent["kind"],result["kind"]), ("intent","result"))
                    self.assertEqual((intent["request_id"],result["request_id"]), (rid,rid))
                    self.assertEqual(intent["args"], dict(text="确定", dialog_id="4242-1"))
                    self.assertTrue(intent["snapshot"]["tiles"])
                    self.assertEqual(intent["action_digest"], "b"*64)
                    self.assertEqual(result["expired_dialog_id"], "4242-1")
                    self.assertEqual(record_check.unresolved(rows), [])
                    self.assertFalse((self.path/"saves/T0002.SAV").exists())
        self.board = fixture.recording_board(2)
        args = self.host.expected("checkpoint") + ["--expected-turn", "2", "--settle-pending",
                                                   "4242", str(seq), rows[-1]["hash"]]
        with self.game():
            self.assertTrue(fixture.run(args)[1]["verified"])
            self.assertFalse(fixture.run(args)[1]["ok"])

    def test_window_expiry_generic_actions_and_untrusted_late_error(self):
        target = dict(expected_turn=1, expected_pid=4242, dialog_id="4242-2")
        for i, name in enumerate(("close-city", "produce", "rates", "respond"), 1):
            with patch.dict(os.environ, CIV2_ACTION_SOURCE="mcp", CIV2_REQUEST_ID=name):
                reply = turn_records.act(name, dict(target), self.fail, lambda *a, **kw: dict(self.board))
                self.assertEqual(reply.get("record_seq"), 2*i, reply)
                self.assertEqual(reply["expired_dialog_id"], target["dialog_id"])
                self.assertNotIn("action_digest", self.rows()[-2])
        for changes in [dict(dialog_id="4242-1"), dict(dialog_id="42-3"), dict(turn=2),
                        dict(game_pid=42), dict(dialog=fixture.dialog("unknown")), dict(desktop_paused=True)]:
            self.assertNotIn("expired_dialog_id", receipts.guard(target, dict(self.board, **changes)))
        old = dict(self.board, dialog_id="4242-2", dialog=fixture.dialog("确认"))
        for extra in [{}, dict(expired_dialog_id="4242-2")]:
            with patch.object(dialogs, "transact", side_effect=[old, dict(ok=False,error="stale_dialog", **extra)]):
                out = dialogs.choose(dict(target))
                self.assertNotIn("expired_dialog_id", out)

    def test_settle_cleared_window_requires_exact_head_and_never_replays_advance(self):
        def arrived():
            before = self.board
            self.board = dict(fixture.recording_board(2), dialog=fixture.dialog("科技进展"), dialog_id="4242-1")
            return receipts.receipt("end-turn", {"ok": True}, before, self.board, "applied", True)
        result = self.act("arrived", arrived)
        self.assertEqual(result["checkpoint"]["error"], "modal_open")
        self.board = fixture.recording_board(2)
        frozen = self.rows()
        digest = frozen[-1]["hash"]
        args = self.host.expected("checkpoint") + ["--expected-turn", "2", "--settle-pending"]
        with self.game():
            for values in [["111", "2", digest], ["4242", "4", digest], ["4242", "3", "b"*64]]:
                self.assertFalse(fixture.run(args + values)[1]["ok"])
                self.assertFalse((self.path / "saves/T0002.SAV").exists())
            exact = args + ["4242", "3", digest]
            code, out = fixture.run(exact)
            self.assertEqual(code, 0, out)
            self.assertEqual((out["turn"], out["verified"], out["latest_save"]), (2, True, "T0002.SAV"))
            self.assertFalse(fixture.run(exact)[1]["ok"])
        self.assertEqual(frozen, self.rows())
        self.assertEqual(len(list((self.path / "saves").glob("T*.SAV"))), 2)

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
        self.board["lease"] = {"client": "private-token", "idle_s": 0}
        for n in (1, 2):
            def move():
                return receipts.receipt("move", {"ok": True}, self.board, self.board, "unchanged", True)
            self.act(f"move-{n}", move, "move")
            receipt = self.pause()
            self.assertEqual((receipt["seq"], receipt["hash"]), (2*n, self.rows()[-1]["hash"]))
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
            self.assertFalse(self.act(f"move-{n}", send, "move")["dispatched"])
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
        def city(index, uid):
            return dict(index=index, id=uid, name="罗马", x=0, y=0, size=1, building=1, building_name="移民",
                        food=None, shields=None, improvements=None, improvement_names=None, output=None)
        self.board.update(cities=[city(2, 10), city(4, 20)],
                          units=[fixture.unit(1, 4, home=4), fixture.unit(2, 7)], active_unit=4)
        self.pause()
        remapped = dict(self.board, cities=[city(0, 30), city(1, 40)],
                        units=[fixture.unit(90, 0, home=1), fixture.unit(91, 2)], active_unit=0)
        with self.assertRaises(ValueError):
            saves.continuation_state(dict(remapped, cities=[dict(index=0, id=1), dict(index=1, id=1)]))
        for wrong in (dict(remapped, active_unit=2), dict(remapped, move_unit=2),
                      dict(remapped, units=[fixture.unit(90, 0, home=0), remapped["units"][1]])):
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

    def test_future_execution_stops_dispatch_before_save(self):
        with turn_records.locked(self.path, self.session) as log:
            log.add("intent", "mcp", 2, "future", command="move", args={}, context={})
        send = Mock()
        result = self.act("new", send)
        self.assertEqual((result["error"], result["dispatched"]), ("wrong_game", False))
        send.assert_not_called()

    def test_five_advances_and_three_confirmations(self):
        for turn in range(1, 6):
            rid = f"turn-{turn}"
            if turn >= 3:
                ack = lambda: receipts.receipt("end-turn", {"ok":True}, self.board, self.board,
                                               "unchanged", False, acknowledgement=True)
                self.assertFalse(self.act("ack-"+rid, ack)["dispatched"])
            def send():
                self.assertEqual(self.rows()[-1]["kind"], "intent")
                return self.advance()
            with self.host.game({"ok":True,"in_game":True}, fixture.recording_board(turn+1)):
                out = self.act("act-"+rid, send)
            self.assertTrue(out["checkpoint"]["verified"], out)
            self.assertEqual(out["record_seq"], len(self.rows()))
        results = [r for r in self.rows() if r["kind"] == "result"]
        self.assertEqual([r["confirms"] for r in results if r["acknowledgement"]],
                         ["act-turn-2", "act-turn-3", "act-turn-4"])
        self.assertEqual(sum(r["dispatched"] for r in results), 5)
        self.assertEqual(len(list((self.path / "saves").glob("T*.SAV"))), 6)
        self.assertEqual(len(list((self.path / "snapshots").iterdir())), 6)
        self.assertFalse((self.path / "agent").exists())

    def test_page_and_cli_do_not_inherit_agent_intent(self):
        for source in ("page", "cli"):
            def move():
                return receipts.receipt("move", {"ok":True}, self.board, self.board, "applied", True)
            result = self.act(source, move, "move", source=source)
            self.assertTrue(result["dispatched"])
            row = self.rows()[-2]
            self.assertEqual(row["source"], source)
            self.assertFalse({"decision", "step", "plan_id"} & row.keys())

    def test_modal_before_first_stable_sample(self):
        self.board = dict(fixture.recording_board(2), dialog=fixture.dialog("科技", ["文字"]), dialog_id="d")
        def answer():
            before = self.board
            self.board = fixture.recording_board(2)
            return receipts.receipt("respond", {"ok":True}, before, self.board, "applied", True)
        with self.host.game({"ok":True, "in_game":True}, fixture.recording_board(2)):
            result = self.act("early", answer, name="respond")
        self.assertTrue(result["checkpoint"]["verified"])
        self.assertEqual(self.rows()[0]["snapshot"]["dialog"]["title"], "科技")
        self.assertTrue(self.rows()[0]["snapshot"]["tiles"])

    def test_post_reply_timeout_preserves_the_original_arrival_for_one_settle(self):
        def advance():
            before = self.board
            self.board = dict(fixture.recording_board(2), dialog=fixture.dialog("旅行者报告"), dialog_id="4242-1")
            return receipts.receipt("end-turn", dict(ok=True), before, self.board, "applied", True)

        self.assertEqual(self.act("advance", advance)["checkpoint"]["error"], "modal_open")
        def answer():
            before, self.board = self.board, fixture.recording_board(2)
            return receipts.receipt("respond", dict(ok=True), before, self.board, "applied", True)

        with patch.object(receipts, "observe", side_effect=[self.board, dict(ok=False,error="timeout")]), \
                patch.object(saves, "save_game") as save:
            result = self.act("reply", answer, name="respond")
            save.assert_not_called()
        self.assertTrue(result["ok"] and result["action_applied"])
        self.assertFalse(result["requires_response"])
        self.assertEqual(result["checkpoint"], dict(ok=False, verified=False, pending=True, turn=2,
                                                    error="timeout", stage="pre_save", save_dispatched=False))
        rows = self.rows()
        self.assertEqual([r["kind"] for r in rows], ["intent","result","arrival","intent","result"])
        self.assertFalse(record_check.unresolved(rows))
        args = self.host.expected("checkpoint") + ["--expected-turn","2","--settle-pending","4242","5",rows[-1]["hash"]]
        with self.game(), patch.object(saves, "save_game", wraps=saves.save_game) as save:
            self.assertTrue(fixture.run(args)[1]["verified"])
            self.assertFalse(fixture.run(args)[1]["ok"])
            save.assert_called_once()
        self.assertEqual(rows, self.rows())

    def test_pre_save_timeout_on_arrival_uses_the_journaled_target(self):
        with patch.object(receipts, "observe", side_effect=[self.board,dict(ok=False,error="timeout")]), \
                patch.object(saves, "save_game") as save:
            result = self.act("arrive", self.advance)
            save.assert_not_called()
        self.assertEqual(result["checkpoint"], dict(ok=False, verified=False, pending=True, turn=2,
                                                    error="timeout", stage="pre_save", save_dispatched=False))
        self.assertEqual(self.rows()[-1]["kind"], "arrival")
        self.assertFalse((self.path/"saves/T0002.SAV").exists())

    def test_pre_save_read_must_match_arrival(self):
        with patch.object(receipts, "observe", side_effect=[self.board,fixture.recording_board(3)]), \
                patch.object(saves, "save_game") as save:
            result = self.act("arrive", self.advance)
            save.assert_not_called()
        self.assertEqual(result["checkpoint"]["error"], "wrong_game")
        self.assertNotIn("stage", result["checkpoint"])

    def test_auto_checkpoint_separates_late_window_from_save_dispatch(self):
        self.advance()
        for response, error in [(dict(ok=False,error="timeout"), "timeout"),
                                (dict(self.board,human_turn=False), "not_your_turn"),
                                (dict(self.board,dialog=fixture.dialog("新通知"),dialog_id="4242-2"), "modal_open")]:
            with self.subTest(error=error), self.host.game(dict(ok=True,in_game=True),response), \
                    patch.object(saves, "save_game") as save:
                self.assertEqual(saves.auto_checkpoint(self.path,self.session,self.board),
                                 dict(ok=False,verified=False,pending=True,turn=2,error=error,
                                      stage="pre_save",save_dispatched=False))
                save.assert_not_called()
        with self.game(), patch.object(saves, "save_game", return_value=dict(ok=False,error="timeout")) as save:
            cp = saves.auto_checkpoint(self.path,self.session,self.board)
            save.assert_called_once()
        self.assertEqual(cp["error"], "timeout")
        self.assertEqual(cp["stage"], "save_attempt")
        self.assertIsNone(cp["save_dispatched"])
        self.assertFalse(cp["verified"])

    def test_arrival_after_a_snapshot_timeout_still_needs_a_separate_checkpoint(self):
        first = self.board.copy()
        box = dict(fixture.dialog("伤亡情况", ["统计", "确定"]), window=334)
        screen = dict(ok=True, in_game=True, turn=2, game_pid=4242, city_window=None, tax_window=None,
                      dialog=box, dialog_id="4242-2", notice=None)
        pipe = Mock(side_effect=[first, dict(ok=True,turn=2), dict(ok=False,error="timeout"), screen])

        def advance():
            self.board = dict(fixture.recording_board(2), **screen)
            return receipts.execute("end-turn", dict(op="end_turn"), 2, pipe)

        result = self.act("advance", advance)
        self.assertEqual([c.args[0]["op"] for c in pipe.call_args_list],
                         ["snapshot","end_turn","snapshot","menu"])
        self.assertTrue(result["requires_response"])
        self.assertEqual(result["checkpoint"]["error"], "modal_open")
        self.assertFalse(result["checkpoint"]["verified"])
        self.assertEqual([r["kind"] for r in self.rows()], ["intent","result","arrival"])
        self.assertEqual(self.rows()[1]["effect"],"applied")
        self.assertFalse((self.path/"saves"/"T0002.SAV").exists())

        def answer():
            before = self.board.copy()
            self.board.update(fixture.recording_board(2))
            return receipts.receipt("respond",dict(ok=True),before,self.board,"applied",True)

        with self.game():
            result = self.act("answer",answer,name="respond")
        self.assertTrue(result["checkpoint"]["verified"],result)
        self.assertTrue((self.path/"saves"/"T0002.SAV").is_file())
        self.assertEqual(sum(r["kind"]=="arrival" for r in self.rows()),1)
        self.assertFalse(record_check.unresolved(self.rows()))

    def test_explicit_page_recovery_saves_only_after_the_underlying_city_is_clear(self):
        # The operator takes a new lease after the managed agent has stopped.
        # Replaying a player intent here would misattribute the recovery.
        self.session["record_mode"] = "managed"
        fixture.session.save(self.path, self.session)
        city = dict(city=0, name="罗马", modal=True)
        def show_advisor():
            before = self.board
            self.board = dict(fixture.recording_board(2), dialog=fixture.dialog("内政顾问"),
                              city_window=city, dialog_id="4242-1")
            return receipts.receipt("end-turn", {"ok": True}, before, self.board, "applied", True)

        with patch.dict(os.environ, CIV2_ACTION_DIGEST="a"*64):
            advance = self.act("next", show_advisor)
        self.assertTrue(advance["turn_advanced"])
        self.assertEqual(advance["checkpoint"]["error"], "modal_open")
        self.board.update(dialog=fixture.dialog("科技进展"), dialog_id="4242-2")
        def page(name, window, after):
            def dispatch():
                before = self.board
                self.board = after
                return receipts.receipt(name, {"ok":True}, before, self.board, "applied", True)
            with patch.dict(os.environ, CIV2_REQUEST_ID=name+"-"+window, CIV2_ACTION_SOURCE="page"):
                return turn_records.act(name, dict(expected_turn=2, expected_pid=4242, dialog_id=window),
                                        dispatch, lambda *a, **kw: self.board.copy())
        stale = page("respond", "4242-1", None)
        self.assertEqual(stale["error"], "stale_dialog")
        self.assertFalse(stale["dispatched"])
        city_only = dict(self.board, dialog=None, dialog_id="4242-3")
        reply = page("respond", "4242-2", city_only)
        self.assertTrue(reply["dispatched"])
        self.assertEqual(reply["checkpoint"]["error"], "modal_open")
        self.assertFalse((self.path/"saves/T0002.SAV").exists())
        clear = fixture.recording_board(2)
        with self.host.game({"ok":True, "in_game":True}, clear):
            closed = page("close-city", "4242-3", clear)
        self.assertTrue(closed["checkpoint"]["verified"])
        self.assertEqual(closed["checkpoint"]["latest_save"], "T0002.SAV")
        files = {p.relative_to(self.path).as_posix():p.read_bytes() for p in (self.path/"executions").iterdir()}
        rows = record_check.ordered_rows(files, self.path.name, mode="managed")
        self.assertEqual([r["turn"] for r in rows if r["kind"]=="arrival"], [2])
        self.assertEqual([(r["source"],r["command"],"action_digest" in r) for r in rows if r["kind"]=="intent"],
                         [("mcp","end-turn",True), ("page","respond",False), ("page","close-city",False)])
        self.assertEqual(record_check.unresolved(rows), [])
        self.assertEqual(self.pause()["seq"], len(rows))

    def test_lost_reply_cannot_be_reported_as_a_refusal_or_retried(self):
        send = Mock(side_effect=OSError("lost reply"))
        out = self.act("once", send)
        self.assertEqual(out["effect"], "unknown")
        self.assertIsNone(out["dispatched"])
        self.assertFalse(self.act("once", send)["dispatched"])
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
                self.assertEqual(record_check.validate(log.files, self.path.name, mode="generic")["pending"], 0)
                rows = record_check.ordered_rows(log.files, self.path.name, mode="generic")
                actual = record_check.unresolved(rows)
                self.assertEqual([row["request_id"] for row in actual], list(expected))
                self.assertEqual(turn_records.check_position(rows, self.session, 2)[2], actual)

            attempt("open", "move", 1, dispatched=True, effect="unknown", requires_response=True)
            check_pending("open")
            attempt("blocked", "respond", 1, dispatched=False, effect="blocked")
            check_pending("open")
            # A window closing does not settle the original write if the next
            # prompt is already on top. A refusal cannot settle it either.
            attempt("city", "close-city", 1, dispatched=True, effect="applied",
                    requires_response=True, action_applied=True, window_resolved=True)
            check_pending("open")
            attempt("unsent", "respond", 1, dispatched=False, effect="blocked",
                    requires_response=False, window_resolved=True)
            check_pending("open")
            attempt("missing", "respond", 1, dispatched=True, effect="applied", window_resolved=True)
            check_pending("open")
            attempt("answer", "respond", 1, dispatched=True, effect="applied",
                    requires_response=False, action_applied=True, window_resolved=True)
            self.assertEqual([r["evidence_request_id"] for r in log.rows if r["kind"] == "resolution"], ["answer"])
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

    def test_writer_verifies_each_append_once_and_rechecks_disk_after_unlock(self):
        with patch.object(record_check, "_execution", wraps=record_check._execution) as checks:
            with turn_records.locked(self.path, self.session) as log:
                for i in range(3):
                    log.add("intent", "mcp", 1, str(i), command="move", args={"unit": 3})
                    log.add("result", "mcp", 1, str(i), command="move", dispatched=True, effect="applied")
                self.assertEqual(checks.call_count, 6)
                log.rows[0]["args"].clear()
            with turn_records.locked(self.path, self.session) as reopened:
                self.assertEqual(checks.call_count, 12)
                self.assertEqual(reopened.rows[0]["args"], {"unit": 3})
                reopened.add("intent", "mcp", 1, "last", command="move", args={})
                self.assertEqual(checks.call_count, 13)
        self.assertEqual(reopened.rows, self.rows())

    def test_export_index_covers_all_turns_once_per_transaction_and_is_never_authority(self):
        self.session["record_mode"] = "managed"
        fixture.session.save(self.path, self.session)
        index = self.path.parent / (".turn-" + self.path.name + ".index")
        def pair(log, turn, rid):
            log.add("intent", "mcp", turn, rid, command="move", args={}, action_digest="f"*64)
            log.add("result", "mcp", turn, rid, command="move", dispatched=True, effect="applied")
        with patch.object(turn_records.atomic, "replace", wraps=turn_records.atomic.replace) as publish:
            with turn_records.locked(self.path, self.session) as log:
                pair(log, 1, "first")
                pair(log, 2, "second")
                self.assertFalse(index.exists())
            self.assertEqual(publish.call_count, 1)
        old = index.read_bytes()
        files = self.path / "executions"
        self.assertEqual(json.loads(old), dict(v=1, id=self.path.name,
            head=json.loads((files/"head.json").read_bytes()),
            sizes={"executions/"+f.name:f.stat().st_size for f in files.glob("*.jsonl")}))
        with patch.object(turn_records.atomic, "replace", side_effect=OSError("index unavailable")):
            with turn_records.locked(self.path, self.session) as log:
                pair(log, 2, "third")
        self.assertEqual(index.read_bytes(), old)
        with turn_records.locked(self.path, self.session) as log:
            self.assertEqual(len(log.rows), 6)
        self.assertFalse((self.path.parent / (".turn-" + self.path.name + ".pending")).exists())

    def test_writer_does_not_publish_prefix_before_successful_install(self):
        with turn_records.locked(self.path, self.session) as log:
            log.add("intent", "mcp", 1, "a", command="move", args={})
            before = log.rows[:]
            with patch.object(turn_records, "_replace", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    log.add("result", "mcp", 1, "a", command="move", dispatched=True, effect="applied")
            self.assertEqual(log.rows, before)
            self.assertEqual(record_check.unresolved(log.rows), before)
            self.assertEqual(self.rows(), before)
            log.add("result", "mcp", 1, "a", command="move", dispatched=True, effect="applied")
            self.assertFalse(record_check.unresolved(log.rows))
            self.assertEqual(log.rows, self.rows())

    def test_recover_interrupted_head_without_replaying_operation(self):
        replace = turn_records._replace
        def interrupt(path, data, stage):
            if path.name == "head.json":
                raise OSError("interrupted")
            replace(path, data, stage)
        with patch.object(turn_records, "_replace", interrupt):
            send = Mock()
            self.assertFalse(self.act("old", send)["dispatched"])
        result = self.act("new", send)
        self.assertEqual(result["error"], "record_error")
        self.assertEqual([r["request_id"] for r in self.rows()], ["old"])
        send.assert_not_called()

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

    def test_reload_preserves_order_and_rejects_replayed_request_ids(self):
        def move():
            return receipts.receipt("move", {"ok":True}, self.board, self.board, "applied", True)
        self.act("before", move, "move")
        store.lock_path().unlink()
        self.session = self.host.saved()
        store.take_lock(self.path, self.session)
        store.save(self.path, self.session)
        send = Mock()
        self.assertFalse(self.act("before", send, "move")["dispatched"])
        send.assert_not_called()
        self.act("after", move, "move")
        rows = self.rows()
        self.assertNotEqual(rows[0]["instance_id"], rows[2]["instance_id"])
        self.assertEqual(rows[2]["seq"], 3)
