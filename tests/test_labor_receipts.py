"""A city refresh, a handler call and a verified result are distinct events."""
import copy
import unittest
from unittest.mock import patch

from test_city_management import sample
from test_execution_archive import append, encode
from test_receipts import labor_success
import civ2lifecycle as client
from civ2lib import board, pipe, receipts, record_check


TARGET = dict(city=0, x=1, y=3, assignment="entertain")


def management(state):
    return state["reports"]["city_management"]["cities"][0]


def reassigned():
    state = sample()
    row = management(state)
    row["worked_tiles"].pop()
    row["unworked_tiles"].append(dict(x=1, y=3, outlined=False))
    row["citizens"].update(content=0, entertainers=2)
    row["economy"].update(food=2, food_surplus=-3, shields=1, net_shields=-2, trade=5, effective_trade=3)
    return state


def archive_rows(result, command="labor"):
    # Rebuild hashes even for mutations. Broken semantics must fail independently.
    files = {}
    append(files, 233, "intent", "adjust", command=command, args=TARGET, action_digest="a" * 64)
    append(files, 233, "result", "adjust", command=command,
           **{k: result[k] for k in record_check.RESULT if k in result})
    return record_check.ordered_rows(files, "sample", mode="managed")


class LaborReceipts(unittest.TestCase):
    def exercise(self, *, before=None, after=None, success=False, mutate=None, reads=2):
        before = sample() if before is None else before
        after = copy.deepcopy(before) if after is None else after
        calls = []
        request = dict(op="act", name="labor", **TARGET)

        def transact(wire, connect_s):
            calls.append(wire["op"])
            if wire["op"] == "snapshot":
                self.assertIs(wire["tiles"], True)
                return before if len(calls) == 1 else after
            self.assertIs(type(wire["id"]), int)
            self.assertTrue(0 < wire["id"] <= 2147483647)
            reply = labor_success(wire)
            if not success:
                reply.pop("city")
                reply.update(ok=False, error="game_fault", reason="opaque")
                reply["labor_attempt"].update(input="none", stage="ready")
            if mutate:
                mutate(reply)
            # Exercise the real transport filtering of the per-call id.
            with patch("builtins.open") as stream, patch.object(pipe.slot_process, "verify", return_value=4242):
                stream.return_value.read.return_value = encode(reply) + b"\n"
                result = pipe.exchange(wire, connect_s)
                stream.return_value.write.assert_called_once()
                return result

        out = receipts.execute("labor", request, 1, transact)
        self.assertEqual(calls, ["snapshot", "act"] + ["snapshot"] * (reads - 1))
        self.assertNotIn("id", request)
        self.assertNotIn("id", out)
        return out

    def test_exact_delta_needs_the_matching_handler_return(self):
        self.assertTrue(board.complete_snapshot(reassigned()))
        result = self.exercise(success=True, after=reassigned())
        self.assertEqual((result["effect"], result["action_applied"]), ("applied", True))
        self.assertFalse(record_check.unresolved(archive_rows(result)))
        for success, after in ((False, reassigned()), (True, dict(ok=False, error="timeout"))):
            self.assert_unknown(self.exercise(success=success, after=after))

    def assert_unknown(self, out):
        self.assertEqual(out["effect"], "unknown")
        self.assertIsNone(out["action_applied"])
        self.assertIsNot(out["dispatched"], False)
        self.assertNotIn("labor_verified", out)
        self.assertEqual(len(record_check.unresolved(archive_rows(out))), 1)

    def test_no_target_input_and_fresh_unchanged_public_view(self):
        for stage in ("owner", "point", "ready"):
            with self.subTest(stage=stage):
                before = dict(sample(), lease=dict(client="player", idle_s=2))
                after = dict(sample(), lease=dict(client="player", idle_s=1))
                out = self.exercise(before=before, after=after,
                                    mutate=lambda r: r["labor_attempt"].update(stage=stage))
                self.assertEqual((out["error"], out["raw_error"], out["effect"]),
                                 ("labor_blocked", "game_fault", "blocked"))
                self.assertIs(out["labor_verified"], True)
                for field in ("ok", "dispatched", "action_applied", "requires_response", "turn_advanced"):
                    self.assertIs(out[field], False)
                self.assertFalse(record_check.unresolved(archive_rows(out)))

    def test_no_recovery_on_worker_drift_missing_read_or_new_window(self):
        for change in (
            lambda s: s.update(game_pid=22),
            lambda s: s.update(turn=234),
            lambda s: s.update(desktop_paused=True),
            lambda s: s.update(background=False),
            lambda s: s.update(lease=dict(client="other", idle_s=2)),
            lambda s: s.update(dialog_id="4242-3", city_window=dict(city=0, modal=False, name="北京")),
            lambda s: s.update(ok=False, error="timeout"),
            lambda s: s["cities"][0].update(id=123),
            lambda s: s["cities"][0].update(building=2),
            lambda s: s["reports"].update(city_management=None),
            lambda s: management(s)["economy"].update(science=5),
            lambda s: management(s)["citizens"].update(content=0, happy=1),
            lambda s: management(s)["worked_tiles"][1].update(food=3),
            lambda s: s["units"][0].update(orders=2),
        ):
            after = sample()
            change(after)
            with self.subTest(line=change.__code__.co_firstlineno):
                self.assert_unknown(self.exercise(after=after))
        for field in ("citizens", "worked_tiles"):
            state = sample()
            management(state)[field] = None
            self.assert_unknown(self.exercise(before=state))

    def test_stage_and_input_are_independent_of_visible_state(self):
        for stage, sent, closed in (("workers", "none", True), ("close", "returned", False),
                                    ("ready", "none", False), ("call", "entered", False)):
            def change(r):
                r["labor_attempt"].update(stage=stage, input=sent, closed=closed)
                if sent != "none":
                    r.update(dispatched=True)

            with self.subTest(stage=stage):
                self.assert_unknown(self.exercise(mutate=change))
        # Frozen pre-fix fault. Error text and a matching screen prove nothing.
        self.assert_unknown(self.exercise(mutate=lambda r: r.pop("labor_attempt")))

    def test_forged_or_misbound_native_reply(self):
        bad = [lambda r: r.pop("id"), lambda r: r.pop("action_path"),
               lambda r: r.update(action_path="game_move"),
               lambda r: r["labor_attempt"].update(v=1,input="paired"), lambda r: r.update(id=r["id"] + 1),
               lambda r: r.update(labor_verified=True), lambda r: r.update(error="labor_blocked"),
               lambda r: r.update(dispatched=False), lambda r: r.update(effect="blocked"),
               lambda r: r.update(error="illegal")]
        for key, value in dict(v=True, turn=233.0, game_pid=42, city=1, x=False, y=5, assignment="work",
                               stage="other", input="unreported", closed=1, extra=True).items():
            bad.append(lambda r, k=key, v=value: r["labor_attempt"].update({k: v}))
        for success, changes in [(False, bad), (True, [lambda r: r.pop("labor_attempt"),
                                                     lambda r: r.update(city=1),
                                                     lambda r: r["labor_attempt"].update(closed=False)])]:
            for i, mutate in enumerate(changes):
                with self.subTest(success=success, case=i):
                    out = self.exercise(success=success, mutate=mutate, reads=1)
                    self.assertEqual(out["error"], "cli_fault")
                    self.assert_unknown(out)

    def test_managed_refusal_binds_the_registered_pair_and_opaque_city(self):
        result = self.exercise()
        rows = archive_rows(result)
        attempt = result["labor_attempt"]
        public = {k: v for k, v in attempt.items() if k != "city"}
        proof = dict(command="labor", turn=233, prev="", instance_id="run", request_id="adjust",
                     action_digest="a" * 64, labor=public)
        client._verify_refusal(rows, proof, 2, "managed")
        self.assertEqual(client.archive._visible_execution(rows[0], True)["args"], TARGET)
        self.assertEqual(client.archive._visible_execution(rows[1], True)["labor_attempt"], attempt)
        self.assertNotIn("labor_attempt", client.archive._visible_execution(rows[1], False))
        for changes in (dict(request_id="other"), dict(action_digest="b" * 64), dict(prev="next"),
                        dict(labor=attempt), dict(labor=dict(public, stage="point")),
                        dict(labor=dict(public, game_pid=99))):
            with self.assertRaises(ValueError):
                client._verify_refusal(rows, dict(proof, **changes), 2, "managed")
        with self.assertRaises(ValueError):
            archive_rows(result, "produce")
        for changes in (dict(raw_error="illegal"), dict(labor_verified=False), dict(effect="unchanged"),
                        dict(dispatched=True), dict(turn_after=234), dict(dialog_id="4242-5"),
                        dict(labor_attempt=dict(attempt, input="down")), dict(labor_attempt=dict(attempt, city=1)),
                        dict(labor_attempt=dict(attempt, closed=False))):
            with self.assertRaises(ValueError):
                archive_rows(dict(result, **changes))
        bare = self.exercise(mutate=lambda r: r.pop("labor_attempt"))
        with self.assertRaises(ValueError):
            archive_rows(dict(bare, dispatched=False))
