"""Use only isolated files, the real execution log, and a simulated snapshot pipe."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import test_checkpoint_commit as fixtures
import civ2commit
from civ2lib import checkpoint_commit, pipe, saves, slot_profile, store, turn_records


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


class CommitPrepared(unittest.TestCase):
    def setUp(self):
        self.fx = fixtures.CheckpointCommit()
        self.fx.setUp()
        self.addCleanup(self.fx.doCleanups)
        old = self.fx.path.parent
        root = old / "abcdef123456"
        games = root / "home" / "games"
        games.mkdir(parents=True)
        game = root / "game"
        game.mkdir()
        (game / "civ2.exe").write_bytes(b"no program")
        store.write_json(root / "slot.json", dict(version=2, slot=root.name, profile=slot_profile.PROFILE,
                         exe_sha256=sha(b"no program"), source_sha256="0" * 64))
        self.path = games / self.fx.path.name
        self.fx.path.rename(self.path)
        lock = json.loads((old / ".active").read_bytes())
        store.write_json(games / ".active", dict(lock, dir=str(self.path)))
        self.env = patch.dict(os.environ, CIV2AGENT_SLOT_DIR=str(root), CIV2AGENT_GAME=str(game),
                              CIV2AGENT_HOME=str(root / "home"), CIV2AGENT_GAMES_DIR=str(games))
        self.env.start()
        self.addCleanup(self.env.stop)
        self.fx.path = self.fx.turn.path = self.fx.turn.host.folder = self.path
        self.marker = self.fx.marker = store.checkpoint_path(self.path)
        self.fx.turn.session.update(slot_id=root.name, game_created="123456789012345678")
        store.save(self.path, self.fx.turn.session)
        self.fx.interrupted("session.json")
        self.expected = checkpoint_commit.prepared(self.path)
        self.args = self.fx.args[1:] + ["--journal-sha256", sha(self.marker.read_bytes()), "--authorize-file-commit"]
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.wire = stack.enter_context(patch.object(pipe, "exchange", side_effect=self.read_only))
        for name in ("save_game", "load_game", "checkpoint", "auto_checkpoint"):
            stack.enter_context(patch.object(saves, name, side_effect=AssertionError("native action forbidden")))

    def read_only(self, payload, connect_s):
        self.assertEqual(payload, {"op": "snapshot"})
        self.assertEqual(store.require_active()[0], self.path)
        with self.assertRaises(store.SessionError):
            with turn_records.reserve(self.path, store.load(self.path)):
                self.fail("writer lock was not held")
        return self.fx.board.copy()

    def files(self):
        return {f: f.read_bytes() for f in self.path.parent.rglob("*") if f.is_file()
                and f.name not in (".turn-writer", ".desktop.writers")}

    def reject(self, args=None):
        before = self.files()
        result = civ2commit.run(self.args if args is None else args)
        self.assertFalse(result["ok"], result)
        self.assertEqual(before, self.files())

    def test_only_installs_original_session_then_refuses_replay(self):
        expected = self.files()
        del expected[self.marker]
        expected[self.path / "session.json"] = store.json_bytes(self.expected["session"])
        result = civ2commit.run(self.args)
        self.assertTrue(result["ok"] and result["active"] and result["file_commit"], result)
        self.assertEqual(expected, self.files())
        self.assertEqual(result["record_seq"], 3)
        self.reject()
        self.wire.assert_called_once()

    def test_missing_or_incomplete_marker_never_reaches_the_game(self):
        self.marker.unlink()
        self.reject()
        for raw in (b"", b'{"version":1,"turn":2}', b"bad\n{}"):
            self.marker.write_bytes(raw)
            self.reject(self.args[:-2] + [sha(raw), self.args[-1]])
        self.wire.assert_not_called()

    def test_explicit_authority_and_full_digest_required(self):
        self.reject(self.args[:-1])
        for field, value in (("--expected-id", "other"), ("--expected-instance", "0"*32),
                             ("--expected-turn", "1"), ("--journal-sha256", "0"*64),
                             ("--journal-sha256", self.marker.read_bytes().splitlines()[0].decode())):
            args = self.args.copy()
            args[args.index(field) + 1] = value
            self.reject(args)
        for key in ("CIV2AGENT_LEASE", "CIV2_REQUEST_ID", "CIV2_ACTION_SOURCE"):
            with patch.dict(os.environ, {key: "gateway"}):
                self.reject()
        with patch.dict(os.environ):
            del os.environ["CIV2AGENT_SLOT_DIR"]
            self.reject()
        self.wire.assert_not_called()

    def test_refuses_altered_lock_log_or_existing_writer(self):
        with turn_records.reserve(self.path, store.load(self.path)):
            self.reject()
        for f in (store.lock_path(), self.path / "executions/T0001.jsonl", self.path / "executions/head.json"):
            old = f.read_bytes()
            f.write_bytes(old + (b" " if f == store.lock_path() else b"x"))
            self.reject()
            f.write_bytes(old)
        other = self.path.parent / (".turn-" + self.path.name + ".pending")
        other.write_bytes(turn_records._encode(self.fx.turn.rows()[-1]))
        self.reject()
        self.wire.assert_not_called()

    def test_lease_file_is_a_fence_even_without_a_game_lease(self):
        lease = self.path.parent / ".lease"
        lease.write_bytes(b"held")
        self.reject()
        self.wire.assert_not_called()

    def test_rejects_moved_board_native_receipt_or_lease(self):
        with patch.dict(self.fx.board["civ"], gold=0):
            self.reject()
        with patch.dict(self.fx.board, game_pid=1):
            self.reject()
        with patch.dict(self.fx.board, lease=dict(client="active", idle_s=2)):
            self.reject()
        with patch.dict(self.fx.board, background=False):
            self.reject()
        with patch.dict(self.fx.board, dialog_id="new"):
            self.reject()
        native = self.path / "saves/T0002.SAV"
        native.write_bytes(native.read_bytes() + b"x")
        self.reject()

    def test_rechecks_authorized_marker_after_observation(self):
        changed = self.marker.read_bytes() + b" "
        def changed_during_read(payload, connect_s):
            self.marker.write_bytes(changed)
            return self.read_only(payload, connect_s)
        self.wire.side_effect = changed_during_read
        old = self.files()
        old[self.marker] = changed
        self.assertFalse(civ2commit.run(self.args)["ok"])
        self.assertEqual(old, self.files())
