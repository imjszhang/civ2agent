"""Mac corroboration for a read timeout after an applied, journalled action."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_execution_archive import append, encode, pack, record_check, recording_board
import civ2lifecycle as client


def pending_case(case):
    f = pack()
    s = dict(json.loads(f["session.json"]), instance_id="run", saved_turn=1, game_pid=42, record_mode="managed")
    f["session.json"] = encode(s)
    clear = dict(dialog=None, dialog_id=None, city_window=None, tax_window=None)
    msg = dict(title="notice", text="", window=31, via="game", kind="controls", options=[dict(index=0, text="OK")])
    panel = dict(clear, dialog=msg, dialog_id="42-1")
    key = record_check.turn_key("run", "advance")
    progress = dict(origin="advance", turn_key=key, game_pid=42, from_turn=1, turn=2,
                    arrived=True, ready=True, input="enter", confirmations=0)
    applied = dict(clear, ok=True, raw_ok=True, raw_error=None, effect="applied", turn_before=1, turn_after=2,
                   turn_advanced=True, dispatched=True, acknowledgement=False, action_applied=True, requires_response=False)
    append(f, 1, "intent", "advance", command="end-turn", turn_key=key, action_digest="a"*64, args={})
    if case == "crossing":
        append(f, 1, "result", "advance", command="end-turn", **panel, ok=False, raw_ok=False, effect="unknown",
               action_applied=None, raw_error="modal_open", error="modal_open", turn_before=1, turn_after=1,
               turn_advanced=False, dispatched=True, acknowledgement=False, requires_response=True)
        append(f, 1, "intent", "answer", command="respond", args=dict(dialog_id="42-1", option=0),
               action_digest="b"*64, context=dict(dialog=msg))
        append(f, 1, "result", "answer", command="respond", **applied)
        append(f, 2, "arrival", "answer", from_turn=1, turn_proof=progress)
        append(f, 1, "resolution", "advance", effect="unknown", evidence_request_id="answer", observed_turn=2)
    else:
        first = dict(applied, **panel, requires_response=True) if case == "reply" else applied
        append(f, 1, "result", "advance", command="end-turn", **first)
        append(f, 2, "arrival", "advance", from_turn=1, turn_proof=progress)
        if case == "reply":
            append(f, 2, "intent", "answer", command="respond", args=dict(dialog_id="42-1", option=0),
                   action_digest="b"*64, snapshot=dict(recording_board(2), game_pid=42, **panel))
            append(f, 2, "result", "answer", command="respond", **dict(applied, turn_before=2, turn_advanced=False))
    rows = record_check.ordered_rows(f, "sample", mode="managed")
    arrive, = (r for r in rows if r["kind"] == "arrival")
    result = next(r for r in reversed(rows) if r["kind"] == "result")
    intent = rows[result["seq"]-2]
    step = dict(id="sample", instance_id="run", game_pid=42, turn=2, arrival=arrive["request_id"],
                request_id=result["request_id"], command=result["command"], error="timeout",
                effect="applied", advanced=case != "reply", target=intent["args"].get("dialog_id"), dialog_id=None,
                prev=intent["prev"], action_digest=intent["action_digest"])
    args = dict(id="sample", title="test", turn=1, sequence=len(rows), record_mode="managed",
                pending_save=step, phase="record")
    if case == "crossing":
        args["modal_step"] = dict(step, turn=1, request="advance", seq=2, action="a"*64, final=True,
                                  prompt=False, reply="42-1")
    cp = dict(ok=False, pending=True, verified=False, stage="pre_save", turn=2, save_dispatched=False, error="timeout")
    log = dict(session_id="sample", instance_id="run", request_id=step["request_id"], command=result["command"],
               request=intent["args"], response=dict(result, checkpoint=cp, record_seq=len(rows), game_pid=42))
    f["log.jsonl"] = encode(log) + b'\n{"command":"dialog"}\n'
    return f, args


class PendingSave(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "Mac archive uses POSIX file locking")
    def test_archive_distinguishes_arrival_reply_and_modal_crossing(self):
        for case in ("direct", "reply", "crossing"):
            files, args = pending_case(case)
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp, \
                    patch.object(client.archive, "fetch", return_value=(files, "a")):
                receipt = client.sync("url", "token", args, Path(tmp), "test")
                self.assertEqual(receipt["verified_pending_save"], args["pending_save"]["request_id"])
                self.assertEqual(receipt["latest_save"], "T0001.SAV")
                self.assertEqual(receipt.get("verified_modal"), "answer" if case == "crossing" else None)

    def test_never_infer_unsent_save_from_a_timeout(self):
        files, args = pending_case("reply")
        session = json.loads(files["session.json"])
        rows = record_check.ordered_rows(files, "sample", mode="managed")
        step = args["pending_save"]
        def check(f=files, s=session, proof=step):
            client._verify_pending_save(rows, proof, len(rows), "managed", s, f, None)
        for change in [dict(arrival="other"), dict(prev="other"), dict(target="42-2"),
                       dict(action_digest="a"*64), dict(request_id="advance"), dict(advanced=True)]:
            with self.assertRaises(ValueError):
                check(proof=dict(step, **change))
        for field in ("pending_action", "acknowledgement", "unidentified_modal", "redirected", "dialog_id"):
            line = json.loads(files["log.jsonl"].splitlines()[0])
            if field == "dialog_id":
                line["request"]["dialog_id"] = "42-3"
            elif field == "redirected":
                line["response"]["checkpoint"][field] = True
            else:
                line["response"][field] = True
            with self.subTest(field=field), self.assertRaises(ValueError):
                check(f={**files, "log.jsonl": encode(line)})
        for log in [b"", files["log.jsonl"]*2, files["log.jsonl"].replace(b'"pre_save"', b'"unknown"'),
                    files["log.jsonl"].replace(b'"save_dispatched": false', b'"save_dispatched": true')]:
            with self.assertRaises(ValueError):
                check(f={**files, "log.jsonl":log})
        with self.assertRaises(ValueError):
            check(f={**files, "saves/T0002.SAV":b"uncertain"})
