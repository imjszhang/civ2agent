"""No live pointer or keyboard path, including compatibility and replay."""
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "cli"))
from civ2lib import commands, pipe, setup_flow


class Background(unittest.TestCase):
    def test_desktop_input_apis_are_absent(self):
        forbidden = re.compile(r"\b(?:Set(?:Physical)?CursorPos|ClipCursor|SendInput|mouse_event|keybd_event|"
                               r"BlockInput|SetForegroundWindow|BringWindowToTop|SwitchToThisWindow|"
                               r"SwitchDesktop|AttachThreadInput|SetActiveWindow|SetFocus|SetCapture|ReleaseCapture|"
                               r"SendKeys|pyautogui|click_screen)\b")
        for folder in ("cli", "dll", "launch", "dashboard/src", "dashboard/web"):
            for path in (ROOT / folder).rglob("*"):
                if path.suffix in (".h", ".cpp", ".ts", ".vue", ".py", ".js"):
                    self.assertIsNone(forbidden.search(path.read_text(encoding="utf8")), str(path))

    def test_background_launcher_cannot_fall_back_to_the_old_game_argument(self):
        env = {"CIV2AGENT_GAME": "legacy", "Path": "other"}
        with patch.dict(os.environ, env, clear=True), patch.object(setup_flow, "game_root", return_value=ROOT), \
                patch.object(Path, "is_file", return_value=True), patch.object(setup_flow.subprocess, "run") as run, \
                patch.object(setup_flow, "wait_ready", return_value={"ok": True, "process_independent": True}), \
                patch.object(setup_flow.subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000, create=True), \
                patch.object(setup_flow, "transact", return_value={"ok": True}):
            run.return_value.returncode = 0
            setup_flow.launch()
            self.assertEqual(run.call_args.args[0][1:], ["--background-game", str(ROOT)])
            self.assertNotIn("CIV2AGENT_GAME", run.call_args.kwargs["env"])
            self.assertTrue(run.call_args.kwargs["creationflags"] & 0x01000000)
            self.assertEqual(os.environ["CIV2AGENT_GAME"], "legacy")
        self.assertEqual(pipe.PIPE, rf"\\.\pipe\civ2agent-v{pipe.PROTOCOL}-player1-reports2")
        for file in ("dll/background.h", "dashboard/src/pipe.ts"):
            self.assertIn(pipe.PIPE.replace("\\", "\\\\"), (ROOT / file).read_text(encoding="utf8"))

    def test_refused_or_unverified_independent_launch_never_falls_back(self):
        with patch.object(setup_flow, "game_root", return_value=ROOT), \
                patch.object(Path, "is_file", return_value=True), \
                patch.object(setup_flow.subprocess, "run") as run, \
                patch.object(setup_flow, "wait_ready", return_value={"ok": True}), \
                patch.object(setup_flow, "transact") as send:
            run.side_effect = PermissionError()
            with self.assertRaises(setup_flow.SessionError):
                setup_flow.launch()
            run.assert_called_once()
            run.side_effect = None
            run.return_value.returncode = 0
            with self.assertRaises(setup_flow.SessionError):
                setup_flow.launch()
            send.assert_not_called()
            send.return_value = {"ok": True, "in_game": False, "process_independent": False}
            with self.assertRaises(setup_flow.SessionError):
                setup_flow.ensure_menu()
            send.assert_called_once()

    def test_replay_stops_before_a_later_write(self):
        response = dict(ok=False, effect="unknown", error="unconfirmed", dispatched=True)
        followup = dict(op="end_turn")
        for have_id in (True, False):
            req = dict(op="act", name="respond", option=0)
            if have_id:
                req["dialog_id"] = "105-2"
            with tempfile.TemporaryDirectory() as folder, patch.object(commands, "transact") as pipe_call, \
                    patch.object(commands, "choose", return_value=response) as choose, patch("builtins.print"):
                file = Path(folder) / "replay.jsonl"
                file.write_text(json.dumps(req) + "\n" + json.dumps(followup), encoding="utf8")
                self.assertEqual(commands.replay(file, None, 1), pipe.EXIT_REFUSED)
                self.assertEqual(choose.call_count, int(have_id))
                pipe_call.assert_not_called()


if __name__ == "__main__":
    unittest.main()
