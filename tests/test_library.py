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
        for name in ("cli", "resources"):
            shutil.copytree(ROOT / name, self.repo / name)
        self.env = dict(os.environ, CIV2AGENT_HOME=str(self.home), CIV2AGENT_GAMES_DIR="")

    def call(self, op, ok=True, **a):
        return self.invoke("civ2library.py", [op], a, ok)

    def invoke(self, script, argv, args, ok):
        result = subprocess.run([sys.executable, str(self.repo / "cli" / script), *argv], cwd=self.root,
                                input=json.dumps(args).encode(), stdout=subprocess.PIPE, env=self.env)
        out = json.loads(result.stdout)
        self.assertEqual(out["ok"], ok, out)
        return out

    def test_materials_and_memory(self):
        guide = dict(kind="guides", name="coast")
        self.call("put", **guide, text="沿海")
        new = self.invoke("civ2session.py", ["new", "--request", "目标", "--guide", "coast"], {}, True)
        self.call("put", **guide, text="新版", previous="沿海")
        self.call("put", **guide, text="覆盖", ok=False)
        self.assertEqual(self.call("read", **guide, version="000001")["text"], "沿海")
        self.assertEqual(self.call("get_context", id=new["id"])["guide"], "沿海")
        self.call("write_notes", id=new["id"], text="局外写入", ok=False)
        self.call("put", kind="rules", name="basic", text="覆盖", ok=False)
        self.call("put", kind="guides", name="../evil", text="越界", ok=False)
        self.call("put", kind="presets", name="bad", text='{"unknown":1}', ok=False)
        self.call("put", kind="presets", name="king", text='{"difficulty":"king"}')
        self.assertEqual(self.call("read", kind="presets", name="king")["text"], '{"difficulty":"king"}')

    def test_import(self):
        data = base64.b64encode(bytes(range(256))).decode()
        self.call("import_save", id="roman", data=data)
        self.call("import_save", id="roman", data="AAAA", ok=False)
        self.assertEqual(self.call("export_save", id="roman", name="import.SAV")["data"], data)
        self.call("export_save", id="roman", name="../session.json", ok=False)

    def test_copy_legacy(self):
        games = self.repo / "games"
        (games / "old").mkdir(parents=True)
        (games / "old/session.json").write_text('{"id":"old"}')
        (games / ".active").touch()
        self.call("migrate", ok=False)
        (games / ".active").unlink()
        self.call("migrate")
        self.call("migrate", ok=False)
        self.assertEqual(self.call("get_context", id="old")["id"], "old")
        self.assertTrue((games / "old/session.json").is_file())
