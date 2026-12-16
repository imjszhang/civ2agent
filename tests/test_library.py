"""Exercise installed CLI paths outside the checkout with disposable user data."""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Library(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.home = self.root / "user"
        self.repo = self.root / "repo"
        shutil.copytree(ROOT / "cli", self.repo / "cli")
        self.env = dict(os.environ, CIV2AGENT_HOME=str(self.home), CIV2AGENT_GAMES_DIR="")

    def call(self, op, ok=True, **a):
        return self.invoke("civ2library.py", [op], a, ok)

    def invoke(self, script, argv, args, ok):
        result = subprocess.run([sys.executable, str(self.repo / "cli" / script), *argv], cwd=self.root,
                                input=json.dumps(args).encode(), stdout=subprocess.PIPE, env=self.env)
        out = json.loads(result.stdout)
        self.assertEqual(out["ok"], ok, out)
        return out

    def test_game_presets_only(self):
        preset = dict(kind="presets", name="coast")
        first = '{"difficulty":"king"}'
        self.call("put", **preset, text=first)
        self.call("put", **preset, text="{}", previous=first)
        self.call("put", **preset, text=first, ok=False)
        self.assertEqual(self.call("read", **preset, version="000001")["text"], first)
        self.assertEqual(self.call("read", **preset)["text"], "{}")
        self.assertEqual(self.call("history", **preset)["versions"], ["000001"])
        self.assertEqual(self.call("list", kind="presets")["items"][0]["name"], "coast")
        for kind in ("guides", "rules"):
            self.call("put", kind=kind, name="coast", text="{}", ok=False)
        self.call("put", kind="presets", name="../evil", text="{}", ok=False)
        self.call("put", kind="presets", name="bad", text='{"unknown":1}', ok=False)

    def test_import(self):
        from test_session import native
        data = base64.b64encode(native(266)).decode()
        self.call("import_save", id="roman", data=data, ok=False)
        self.call("import_save", id="roman", data=data, record_mode="managed", ok=False)
        self.call("import_save", id="roman", data="AAAA", record_mode="generic", ok=False)
        self.call("import_save", id="roman", data=data, record_mode="generic")
        self.call("import_save", id="roman", data=data, record_mode="generic", ok=False)
        self.assertEqual(self.call("export_save", id="roman", name="import.SAV")["data"], data)
        self.call("export_save", id="roman", name="../session.json", ok=False)
        record = json.loads((self.home / "games/roman/session.json").read_bytes())
        self.assertEqual((record["turn_records"], record["record_mode"], record["imported"]), (2, "generic", True))
        self.assertIn("import.SAV", record["save_receipts"])
