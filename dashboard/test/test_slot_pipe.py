"""Verify the gateway cannot use a copied slot ID to read or acquire a lease."""
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import slot_pipe
from civ2lib import pipe, slot_process
from civ2lib.config import Slot


class SlotPipe(unittest.TestCase):
    def test_same_id_but_different_installation_cannot_receive_a_request(self):
        key = "123456abcdef"
        root = Path.cwd() / "A" / key
        selected = Slot(root, key, root / "game", root / "home", root / "home/games")
        handle = MagicMock()
        other = Path.cwd() / "B" / key / "game/civ2.exe"
        wrong = (other, slot_process.Process(77, "12345"))
        with patch.object(slot_pipe, "slot", return_value=selected), patch.object(pipe, "slot", return_value=selected), \
                patch.object(pipe, "open", create=True, return_value=handle), patch.object(slot_process, "_check_launcher"), \
                patch.object(slot_process, "_server_pid", return_value=77), \
                patch.object(slot_process, "_image", return_value=wrong) as image, \
                patch.object(slot_process, "_images", side_effect=AssertionError("unexpected sibling scan")):
            for payload in ({"op": "hello"}, {"op": "snapshot"}, {"op": "menu"},
                            {"op": "player_status", "expected_pid": 77, "lease": "private"},
                            {"op": "lease", "action": "hold", "lease": "private"}):
                args = {"connectMs": 10, "payload": dict(payload, slot_id=key)}
                reply = slot_pipe.request(args)["response"]
                self.assertEqual(reply["error"], "wrong_game")
                self.assertIs(reply["dispatched"], False)
            image.return_value = (selected.game / "civ2.exe", slot_process.Process(99, "67890"))
            self.assertEqual(slot_pipe.request(args)["response"]["error"], "wrong_game")
            handle.write.assert_not_called()
