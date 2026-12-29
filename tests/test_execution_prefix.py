"""Check incremental execution validation against the full v2 archive verifier."""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
from civ2lib import record_check as records, turn_records
from civ2lib.store import SessionError
from test_execution_archive import append, encode


HEAD = records.EXECUTION_HEAD
ONE = "executions/T0001.jsonl"
TWO = "executions/T0002.jsonl"


def empty():
    return {HEAD: encode(dict(seq=0, hash=""))}


def initial():
    files = empty()
    append(files, 1, "intent", "a", command="end-turn", args={})
    append(files, 1, "result", "a", command="end-turn", dispatched=True, effect="unknown")
    append(files, 2, "arrival", "a", from_turn=1)
    return files


def verified(files):
    return records.ExecutionPrefix(files, "sample", mode="generic")


def extend(prefix, files):
    return prefix.extend(files, "sample", mode="generic")


class ExecutionPrefixTests(unittest.TestCase):
    def compare(self, prefix, files):
        rows = records.ordered_rows(files, "sample", mode="generic")
        self.assertEqual(prefix.rows, rows)
        self.assertEqual(rows, prefix.rows)
        self.assertEqual(prefix.rows[:], rows)
        self.assertEqual(list(reversed(prefix.rows)), rows[::-1])
        self.assertEqual(prefix.summary(), records.validate(files, "sample", mode="generic"))
        self.assertEqual(prefix.unresolved(), records.unresolved(rows))
        self.assertEqual(records.unresolved(prefix.rows), records.unresolved(rows))
        done = {r["request_id"] for r in rows if r["kind"] == "resolution" or "confirmed_by" in r}
        results = {r["request_id"]: r for r in rows if r["kind"] == "result"}
        self.assertEqual(prefix.rows.unproven_results(),
                         [r for rid, r in results.items() if r.get("effect") == "unknown" and rid not in done])
        for r in rows:
            self.assertEqual(prefix.rows.result(r["request_id"]), results.get(r["request_id"], {}))
        for turn in (1, 2, 3):
            self.assertEqual(prefix.rows.end_requested("run", turn), any(
                r["command"] == "end-turn" and r["turn"] == turn and r.get("dispatched") is not False
                for r in results.values()))
        for n in range(len(rows)+1):
            session = dict(saved_seq=n, saved_hash=rows[n-1]["hash"] if n else "")
            for turn in (1, 2, 3):
                try:
                    expected = turn_records.check_position(rows, session, turn)
                except SessionError:
                    with self.assertRaises(SessionError):
                        turn_records.check_position(prefix.rows, session, turn)
                else:
                    self.assertEqual(turn_records.check_position(prefix.rows, session, turn), expected)

    def test_late_evidence_is_merged_in_global_order_across_multiple_files(self):
        files = initial()
        base = verified(files)
        self.compare(base, files)
        self.assertEqual(base.summary()["pending"], 0)
        self.assertEqual([x["request_id"] for x in base.unresolved()], ["a"])
        changed = dict(files)
        append(changed, 2, "intent", "b", command="respond", args={"option": 0})
        append(changed, 2, "result", "b", command="respond", dispatched=True, effect="applied")
        append(changed, 1, "resolution", "a", evidence_request_id="b", effect="unknown")
        append(changed, 2, "intent", "c", command="move", args={"unit": 7})
        tip = extend(base, changed)
        self.compare(base, files)
        self.compare(tip, changed)
        self.assertEqual(tip.summary()["pending"], 1)
        self.assertEqual([r["request_id"] for r in tip.unresolved()], ["c"])
        self.compare(extend(tip, {**changed, HEAD: changed[HEAD]+b"\n", "other": b"safe"}), changed)

    def test_fork_does_not_borrow_a_confirmation_or_mutate_the_old_rows(self):
        first = initial()
        original = dict(first)
        first[ONE] = bytearray(first[ONE])
        prefix = verified(first)
        first[ONE][:] = b"garbage"
        first[HEAD] = b"{}"
        for obj in (prefix.rows[0], prefix.rows[:1][0], next(iter(prefix.rows))):
            obj["args"]["city"] = 7
            obj["command"] = "another"
        prefix.summary().update(seq=99, format="v2")
        prefix.unresolved()[0]["dispatched"] = False
        prefix.rows.result("a").clear()
        prefix.rows.unproven_results()[0].clear()
        records.unresolved(prefix.rows)[0].clear()
        self.compare(prefix, original)
        fork = dict(original)
        append(fork, 2, "intent", "b", command="end-turn", args={})
        append(fork, 2, "result", "b", command="end-turn", dispatched=False, acknowledgement=True, confirms="a")
        tip = extend(prefix, fork)
        self.assertEqual(tip.unresolved(), [])
        self.compare(tip, fork)
        self.compare(prefix, original)
        other = dict(original)
        append(other, 2, "intent", "b", command="move", args={"unit": 2})
        self.compare(extend(prefix, other), other)
        with self.assertRaises(ValueError):
            extend(tip, other)

    def test_reject_rewrite_even_if_standalone_chain_is_valid(self):
        files = initial()
        prefix = verified(files)
        for name in [ONE, TWO]:
            changed = {**files, name: b" " + files[name]}
            records.ordered_rows(changed, "sample", mode="generic")
            with self.assertRaisesRegex(ValueError, "changed execution prefix"):
                extend(prefix, changed)
            with self.assertRaises(ValueError):
                extend(prefix, {k: v for k, v in files.items() if k != name})
        for gid, v, mode in [("other", 2, "generic"), ("sample", 2.0, "generic"), ("sample", 2, "managed")]:
            with self.assertRaises(ValueError):
                prefix.extend(files, gid, v, mode=mode)
        self.compare(prefix, files)

    def test_bad_head_names_json_order_and_digest_fail_for_both_paths(self):
        files = initial()
        prefix = verified(files)
        good = dict(files)
        append(good, 2, "intent", "b", command="move", args={"unit": 2})
        append(good, 2, "result", "b", command="move", dispatched=True, effect="applied")
        previous = files[TWO]
        a, b = good[TWO][len(previous):].splitlines(keepends=True)
        malformed = [
            {HEAD: files[HEAD]}, {HEAD: good[HEAD].replace(b'"seq": 5', b'"seq": 5, "seq": 5')},
            {HEAD: good[HEAD].replace(b'"seq": 5', b'"seq": 5.0')},
            {HEAD: encode(dict(seq=5, hash="a"*64))}, {"agent/file": b"x"},
            {"Executions/T0099.jsonl": b""}, {"executions/T0003.jsonl": b""},
            {TWO: previous+b+a}, {TWO: previous+a+a}, {TWO: previous+b},
            {TWO: previous+a+b[:-1]}, {TWO: previous+a+b.replace(b"\n", b"\r\n")},
            {TWO: previous+a.replace(b'"unit": 2', b'"unit": 9')+b},
            {TWO: previous+a.replace(b'"unit": 2', b'"unit": 2, "unit": 2')+b},
            {TWO: previous+a.replace(b'"unit": 2', b'"unit": {"token": "x"}')+b},
            {TWO: previous+a+b, ONE: files[ONE]+b},
        ]
        for change in malformed:
            bad = {**good, **change}
            with self.subTest(change=list(change)):
                with self.assertRaises(ValueError):
                    records.ordered_rows(bad, "sample", mode="generic")
                with self.assertRaises(ValueError):
                    extend(prefix, bad)
        self.compare(extend(prefix, good), good)

    def test_invalid_links_after_valid_suffix_do_not_pollute_indices(self):
        files = initial()
        base = verified(files)
        valid = dict(files)
        append(valid, 2, "intent", "b", command="respond", args={"option": 0})
        append(valid, 2, "result", "b", command="respond", dispatched=True, effect="applied")
        for turn, kind, rid, fields in [
                (2, "intent", "a", dict(command="move", args={})),
                (1, "result", "a", dict(command="end-turn")),
                (2, "arrival", "a", dict(from_turn=1)),
                (2, "result", "missing", dict(command="move")),
                (1, "resolution", "a", dict(evidence_request_id="missing")),
                (2, "resolution", "b", dict(evidence_request_id="b")),
                (2, "intent", "bad", dict(command="move", args={}, action_digest="a"*64))]:
            bad = dict(valid)
            append(bad, turn, kind, rid, **fields)
            with self.assertRaises(ValueError):
                records.ordered_rows(bad, "sample", mode="generic")
            with self.assertRaises(ValueError):
                extend(base, bad)
            self.compare(extend(base, valid), valid)

    def test_tracker_lives_across_appends_and_possible_dispatch_is_not_retryable(self):
        for dispatched in [True, None, False]:
            files = empty()
            append(files, 1, "intent", "one", command="end-turn", args={},
                   turn_key=records.turn_key("run", "one"))
            a = verified(files)
            append(files, 1, "result", "one", command="end-turn", dispatched=dispatched, effect="unknown")
            b = extend(a, files)
            append(files, 1, "intent", "two", command="end-turn", args={},
                   turn_key=records.turn_key("run", "two"))
            if dispatched is False:
                self.compare(extend(b, files), files)
            else:
                with self.assertRaisesRegex(ValueError, "repeated end-turn"):
                    extend(b, files)

    def test_no_historical_parsing_hashing_or_link_walk_on_normal_append(self):
        files = empty()
        for i in range(100):
            append(files, 1, "intent", str(i), command="move", args={"unit": i+1})
            append(files, 1, "result", str(i), command="move", effect="applied", dispatched=True)
        prefix = verified(files)
        extra = dict(files)
        append(extra, 2, "intent", "new", command="move", args={"unit": 1})
        append(extra, 2, "result", "new", command="move", effect="applied", dispatched=True)
        with patch.object(records, "digest", wraps=records.digest) as hashes, \
             patch.object(records, "_parse", wraps=records._parse) as parses, \
             patch.object(records, "_execution", wraps=records._execution) as checks, \
             patch.object(records, "check_labor", wraps=records.check_labor) as links:
            extend(prefix, files)
            self.assertEqual((hashes.call_count, parses.call_count, checks.call_count, links.call_count),
                             (0, 1, 0, 0))
            tip = extend(prefix, extra)
            self.assertEqual((hashes.call_count, parses.call_count, checks.call_count, links.call_count),
                             (2, 4, 2, 1))
            self.assertEqual(tip.summary()["seq"], 202)
            self.assertEqual(records.unresolved(tip.rows), [])
        self.assertEqual(tip.rows, records.ordered_rows(extra, "sample", mode="generic"))
