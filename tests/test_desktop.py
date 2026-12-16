"""A durable handover is visible even to a standalone CLI and a replay."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


class DesktopPause(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.games = Path(temp.name)
        # No file contents, process status or lease may override the marker.
        (self.games / ".desktop.json").write_text("{", encoding="utf8")

    def invoke(self, script, *args, body=None):
        env = dict(os.environ, CIV2AGENT_GAMES_DIR=str(self.games))
        result = subprocess.run([sys.executable, str(ROOT / "cli" / (script + ".py")), *args],
                                env=env, input=json.dumps(body), text=True, capture_output=True,
                                encoding="utf8", timeout=10)
        return json.loads(result.stdout.strip().splitlines()[-1])

    def test_guard_precedes_game_pipe_and_any_local_mutation(self):
        for args in (("civ2ctl", "end-turn"), ("civ2ctl", "events"), ("civ2ctl", "skip-intro"),
                     ("civ2ctl", "call", "respond", '{"option":1}'), ("civ2ctl", "replay", "missing"),
                     ("civ2session", "new", "--request", "test"), ("civ2session", "resume", "missing"),
                     ("civ2session", "rule", "--use", "basic"), ("civ2session", "close"),
                     ("civ2session", "checkpoint"), ("civ2library", "write_notes"),
                     ("civ2library", "write_strategy"), ("civ2library", "import_save"),
                     ("civ2library", "put"), ("civ2library", "migrate")):
            with self.subTest(args=args):
                result = self.invoke(*args, body={})
                self.assertEqual(result.get("error"), "desktop_paused", result)
                self.assertIs(result.get("dispatched"), False)
        self.assertEqual({f.name for f in self.games.iterdir()}, {".desktop.writers", ".desktop.json"})
        self.assertTrue(self.invoke("civ2ctl", "tools")["ok"])
        self.assertTrue(self.invoke("civ2session", "list")["ok"])

    def test_replay_cannot_issue_internal_commands(self):
        (self.games / ".desktop.json").unlink()
        for req in (dict(op="desktop", action="resume"), dict(op="lease", action="hold"),
                    dict(op="end_turn", lease="obsolete")):
            replay = self.games / "replay.jsonl"
            replay.write_text(json.dumps(req) + "\n", encoding="utf8")
            self.assertEqual(self.invoke("civ2ctl", "replay", str(replay))["error"], "illegal")

    @unittest.skipUnless(sys.platform == "win32", "Win32 file sharing")
    def test_inflight_cli_and_helper_exclude_one_another(self):
        import ctypes
        from ctypes import wintypes as w
        with patch.object(sys, "path", [str(ROOT / "cli"), *sys.path]):
            from civ2lib import desktop

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = kernel.CreateFileW
        create.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
        create.restype = w.HANDLE
        kernel.CloseHandle.argtypes = [w.HANDLE]
        invalid = w.HANDLE(-1).value
        marker = self.games / ".desktop.json"
        marker.unlink()
        (self.games / ".active").touch()

        def exclusive():
            # Mirror the helper's share-mode-zero probe after persisting the pause.
            return create(str(self.games / ".desktop.writers"), 0x40000000, 0, None, 4, 0x80, None)

        with patch.object(desktop, "games_dir", return_value=self.games):
            with desktop.writer_guard():
                marker.touch()
                probe = exclusive()
                if probe != invalid:
                    kernel.CloseHandle(probe)
                    self.fail("a CLI writer was still active")
                self.assertEqual(ctypes.get_last_error(), 32)  # ERROR_SHARING_VIOLATION
            probe = exclusive()
            self.assertNotEqual(probe, invalid)
            try:
                with self.assertRaises(desktop.SessionError) as locked:
                    with desktop.writer_guard():
                        self.fail("a writer passed an exclusive helper probe")
                self.assertEqual(locked.exception.response["error"], "desktop_unverified")
            finally:
                self.assertTrue(kernel.CloseHandle(probe))
            with self.assertRaises(desktop.SessionError) as paused:
                with desktop.writer_guard():
                    self.fail("a writer passed a durable pause")
            self.assertEqual(paused.exception.response["error"], "desktop_paused")

    def test_native_helper_has_no_input_injection_or_capture(self):
        source = "\n".join(p.read_text(encoding="utf8") for p in (ROOT / "desktop").iterdir() if p.suffix in (".cpp", ".h"))
        self.assertNotRegex(source, r"\b(?:VK_F12|SendInput|mouse_event|keybd_event|Set(?:Physical)?CursorPos|"
                                    r"ClipCursor|AttachThreadInput|SetForegroundWindow|SwitchToThisWindow|"
                                    r"BlockInput|PrintWindow|BitBlt|SetFocus|SetCapture|SetActiveWindow)\b")
        self.assertCountEqual(re.findall(r"\bSwitchDesktop\(([^)]+)\)", source), ["h.target", "h.home"])
        self.assertNotIn('L"Default"', source)
        self.assertIn("WTS_SESSIONSTATE_UNLOCK", source)
        self.assertIn("RegisterHotKey", source)
        self.assertIn("EnumDesktopWindows", source)
        self.assertIn("GetProcessTimes", source)


if __name__ == "__main__":
    unittest.main()
