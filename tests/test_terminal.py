"""An outcome, action delivery, and safe cleanup are three separate facts."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_execution_archive import pack, append, encode
import civ2lifecycle as client
from civ2lib import terminal

DIALOG = dict(title="国防顾问", text="罗马已经被苏人所灭亡.\n", kind="controls", via="game",
              window=55, options=[dict(text="确定", index=0)])
WHO = dict(civ="罗马人", leader="凯撒", human=1, difficulty=5)


def loss(applied=False):
    files = pack()
    session = dict(json.loads(files["session.json"]), instance_id="run", game_pid=4242, identity=WHO,
                   saved_turn=1)
    files["session.json"] = encode(session)
    append(files, 1, "intent", "end", command="end-turn", args={})
    fields = dict(dispatched=True, effect="unknown", dialog_id="4242-4", turn_before=1,
                  turn_after=1, turn_advanced=False, dialog=DIALOG)
    if applied:
        fields.update(effect="applied", action_applied=True)
    append(files, 1, "result", "end", command="end-turn", **fields)
    action = dict(session_id="sample", instance_id="run", command="end-turn", request_id="end",
                  request=dict(expected_pid=4242, expected_turn=1),
                  response=dict(game_pid=4242, record_seq=2, turn=1, **fields))
    files["log.jsonl"] = encode(action) + b"\n"
    return files, session


class Terminal(unittest.TestCase):
    def test_fully_confirmed_result_is_bound_to_restored_notice(self):
        files, session = loss(applied=True)
        fact = client.outcome_proof(files, session)
        mark = dict(sequence=2, hash=fact["hash"], notice="4242-4", request_id="end")
        session.update(status="ended", end={"outcome": "defeat"}, outcome="defeat",
                       restored_instance="run", terminal_close=mark)
        self.assertEqual(client.checked_end(files, session), fact)
        for delta in (dict(terminal_close=dict(mark, notice="4242-7")), dict(progress_gap=True),
                      dict(restored_instance="other"),dict(status="active"), dict(outcome="victory")):
            with self.assertRaises(ValueError):
                client.checked_end(files, dict(session, **delta))
        with self.assertRaises(ValueError):
            client.checked_end(loss()[0], session)
    def test_victim_must_be_the_whole_name(self):
        self.assertEqual(terminal.notice(DIALOG, WHO), ("defeat", "adviser"))
        for text in ("罗马人已经被苏人所灭亡.", "新罗马已经被苏人所灭亡.", "埃及已经被罗马人所灭亡.",
                     "罗马已经被罗马人所灭亡.", "也许罗马已经被苏人所灭亡.", "罗马被围困", ""):
            self.assertIsNone(terminal.notice(dict(DIALOG, text=text), WHO))
        for patch_ in (dict(title="情报"), dict(window=0), dict(via="desktop"), dict(kind="list"),
                       dict(options=DIALOG["options"]*2), dict(edits=[""])):
            self.assertIsNone(terminal.notice(dict(DIALOG, **patch_), WHO))
        self.assertIsNone(terminal.notice(DIALOG, {}))
        self.assertIsNone(terminal.explicit_outcome(dict(title="胜利", text="你战败了")))
        self.assertEqual(terminal.explicit_outcome(dict(title="Game over", text="You have won!")), "victory")

    def test_preserve_known_loss_and_unknown_command(self):
        files, s = loss()
        files["log.jsonl"] += encode(dict(command="dialog", response=dict(dialog=dict(window=0)))) + b"\n"
        saved = files.copy()
        fact = client.outcome_proof(files, s)
        self.assertEqual((fact["outcome"], fact["saved_seq"], fact["sequence"], fact["effect"],
                          fact["unresolved"]), ("defeat", 0, 2, "unknown", 1))
        self.assertEqual(files, saved)
        append(files, 1, "intent", "other", command="move", args={})
        self.assertIsNone(client.outcome_proof(files, s))

    def test_never_infer_from_stale_or_inconsistent_evidence(self):
        files, s = loss()
        for update in (dict(game_pid=71), dict(turn=2), dict(instance_id="other"), dict(saved_seq=1),
                       dict(outcome="victory"), dict(identity=dict(WHO, leader="其他人")),
                       dict(identity=dict(WHO, human=2)), dict(identity=dict(WHO, civ="罗马帝国人"))):
            with self.subTest(update=update):
                self.assertIsNone(client.outcome_proof(files, dict(s, **update)))
        old = files["log.jsonl"]
        for data in (b"", old*2, old.replace(b"4242", b"2024"), old.replace(b"end-turn", b"move"),
                     old.replace(b"sample", b"other"), old.replace(b"unknown", b"applied")):
            files["log.jsonl"] = data
            self.assertIsNone(client.outcome_proof(files, s))

    @unittest.skipUnless(os.name == "posix", "Mac archives")
    def test_raw_receipt_can_only_prove_the_result_not_a_continuation(self):
        files, s = loss()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            original = dict(id="sample", title="test", created="a", instance_id="run", game_pid=4242,
                            turn=1, sequence=2, record_mode="generic")
            with patch.object(client.archive, "fetch", return_value=(files, "a")):
                receipt = client.sync("url", "token", dict(original, phase="evidence"), root, "pc")
            anchor = dict(original, version=receipt["version"], hash=receipt["executions"]["hash"],
                          latest_save=s["latest_save"])
            with self.assertRaises(ValueError):
                client.verify_local(root, anchor, "pc")
            fact = client.verify_local(root, dict(anchor, terminal_only=True), "pc")
            self.assertEqual(fact["game_result"], receipt["game_result"])
            self.assertTrue(fact["raw_only"])
            self.assertEqual(fact["status"], "active")
            for update in (dict(sequence=1), dict(hash=""), dict(game_pid=9), dict(instance_id="new")):
                with self.subTest(update=update), self.assertRaises(ValueError):
                    client.verify_local(root, dict(anchor, terminal_only=True, **update), "pc")
