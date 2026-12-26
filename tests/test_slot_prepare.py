"""Exercise copy preparation with synthetic bytes, never a real installation."""
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import civ2slot
from civ2lib import config, slot_process, slot_profile
from slot_fixture import stock_image


class PrepareSlotTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.source = self.base / "source"
        self.source.mkdir()
        self.parent = self.base / "test"
        self.parent.mkdir()
        self.exe = self.source / "civ2.exe"
        self.original = stock_image(civ2slot.MUTEX)
        self.exe.write_bytes(self.original)
        for name in ("Civ2UIALauncher.exe", "Civ2UIA.dll", "CIV2.DAT", ".env", "old.SAV", "old.HOT"):
            (self.source / name).write_bytes(b"original")
        (self.source / "Sound").mkdir()
        (self.source / "Sound" / "old.MP").touch()
        (self.source / "Sound" / "unit.wav").touch()
        allow = patch.multiple(civ2slot, SIZE=len(self.original), STOCK={hashlib.sha256(self.original).hexdigest()})
        allow.start()
        self.addCleanup(allow.stop)

    def make(self):
        return Path(civ2slot.prepare(self.source, self.parent)["slot_dir"])

    @unittest.skipUnless(shutil.which("c++"), "requires a C++17 compiler")
    def test_native_verifier_matches_preparation_with_windows_paths(self):
        repo = Path(__file__).resolve().parents[1]
        program = self.base / "roundtrip.exe"
        subprocess.run(["c++", "-std=c++17", "-I", repo/"dll", repo/"tests/cpp/profile_roundtrip.cpp",
                        "-o", program], check=True)
        root = PureWindowsPath(r"D:\Pools\Test A\0123456789ab")
        image = self.original.replace(civ2slot.MUTEX, b"Civ2AgentP1-0123456789ab_\0")
        copy = slot_profile.bind_profile(image, root)
        profile = slot_profile.encoded(root)
        self.assertIn(profile + b"\0", copy)
        test_file = self.base/"fixture.data"
        def check(data, expected):
            test_file.write_bytes(data)
            self.assertEqual(subprocess.run([program, test_file, self.exe]).returncode, expected)
        check(copy, 0)
        check(image, 1)   # old mutex-only copy
        check(copy.replace(profile, profile.replace(b"Test A", b"Test B")), 1)
        check(copy.replace(b"CIV?INI", b"CIV.INI"), 1)
        check(copy[:521]+image[521:525]+copy[525:], 1)
        table = copy.index(slot_profile.MAGIC) + 8
        check(copy[:table]+b"\xff"+copy[table+1:], 1)
        check(copy[:table]+b"\0"+copy[table+1:], 1)
        check(copy[:table], 1)

    def test_copies_are_independent(self):
        a, b = self.make(), self.make()
        self.assertNotEqual(a, b)
        for root in (a, b):
            game = root / "game"
            data = (game / "civ2.exe").read_bytes()
            token = b"Civ2AgentP1-" + root.name.encode() + b"_\0"
            self.assertEqual(slot_profile.restore_profile(data.replace(token, civ2slot.MUTEX), root), self.original)
            self.assertFalse((game / "CIV2.DAT").samefile(self.source / "CIV2.DAT"))
            self.assertTrue((game / "Sound" / "unit.wav").is_file())
            self.assertTrue((game / "SAVE").is_dir())
            self.assertEqual(list((root / "home" / "games").iterdir()), [])
            for name in (".env", "old.SAV", "old.HOT", "Sound/old.MP"):
                self.assertFalse((game / name).exists())
            with patch.dict(os.environ, {config.SLOT_ENV: str(root)}, clear=True):
                self.assertEqual(config.slot().game, game)
        (a / "game" / "CIV2.DAT").write_bytes(b"changed")
        for other in (self.source, b / "game"):
            self.assertEqual((other / "CIV2.DAT").read_bytes(), b"original")
        self.assertEqual(self.exe.read_bytes(), self.original)

    def test_every_filename_reference_resolves_inside_its_own_slot(self):
        shared = self.source / "CiV.InI"
        shared.write_bytes(b"private preferences from another installation")
        launcher = self.source / "Civ2UIALauncher.ini"
        launcher.write_bytes(b"bUnitsLimit=0")
        roots = [self.make() for _ in range(7)]
        for i, root in enumerate(roots):
            profile = slot_profile.filename(root)
            self.assertFalse((root/"game"/shared.name).exists())
            self.assertEqual((root/"game"/launcher.name).read_bytes(), launcher.read_bytes())
            self.assertEqual(profile.read_bytes(), b"[Civilization Gold]\r\nHerald Warning Shown=1\r\n")
            game = (root/"game"/"civ2.exe").read_bytes()
            self.assertNotIn(b"civ.ini", game.lower())
            self.assertEqual(len(game), len(self.original))
            for offset in (521, 613, 691):
                addr, = struct.unpack_from("<I", game, offset)
                name = game[1024+addr-0x402000:].split(b"\0",1)[0]
                self.assertEqual(name, str(profile).encode("ascii"))
            profile.write_bytes(str(i).encode())
            with patch.dict(os.environ, {config.SLOT_ENV: str(root)}, clear=True):
                slot_process.require_profile(config.slot())
            with self.assertRaises(ValueError):
                slot_profile.restore_profile(game, roots[i-1])
        self.assertEqual([slot_profile.filename(r).read_bytes() for r in roots], [str(i).encode() for i in range(7)])
        self.assertEqual(shared.read_bytes(), b"private preferences from another installation")

    def test_incomplete_first_run_profile_prevents_publication(self):
        check = slot_profile.launch_check

        def truncate(root):
            check(root)
            slot_profile.filename(root).write_bytes(b"[Civilization Gold]\r\n")

        with patch.object(slot_profile, "launch_check", side_effect=truncate):
            with self.assertRaisesRegex(ValueError, "初始配置"):
                self.make()
        self.assertFalse(list(self.parent.iterdir()))

    def test_profile_alias_or_old_manifest_prevents_admission(self):
        root, peer = self.make(), self.make()
        file = slot_profile.filename(root)
        with patch.dict(os.environ, {config.SLOT_ENV: str(root)}, clear=True):
            file.unlink()
            with self.assertRaises(config.GamePathError):
                slot_process.require_profile(config.slot())
            os.link(slot_profile.filename(peer), file)
            with self.assertRaises(config.GamePathError):
                slot_process.require_profile(config.slot())
            # Keep status and cleanup usable when only preferences have changed.
            self.assertEqual(config.slot().id, root.name)
            manifest = root/"slot.json"
            row = json.loads(manifest.read_text())
            row["version"] = 1
            manifest.write_text(json.dumps(row))
            with self.assertRaises(config.GamePathError):
                config.slot()

    def test_profile_modified_uia_and_unrecognised_layout_fail_closed(self):
        for literal in (b"CIV.INI\0", "civ.ini\0".encode("utf-16le")):
            (self.source/"Civ2UIA.dll").write_bytes(b"new build\0" + literal)
            with self.assertRaisesRegex(ValueError, "Civ2UIA"):
                self.make()
            self.assertFalse(list(self.parent.iterdir()))
        for change in (self.original.replace(b"cIv.InI", b"cIv?InI"),
                       self.original.replace(struct.pack("<I", 0x402060), bytes(4)),
                       self.original[:1324]+b"x"*(2048-1324),
                       self.original[:-22]+"civ.ini\0".encode("utf-16le")+bytes(6)):
            with self.assertRaises(ValueError):
                slot_profile.bind_profile(change, self.parent / "0123456789ab")

    def test_default_controller_distinguishes_many_slots_from_unknown_images(self):
        roots = [self.make() for _ in range(5)]
        peers = [(d / "game" / "civ2.exe", slot_process.Process(i, str(i))) for i, d in enumerate(roots, 100)]
        original = slot_process.Process(1, "10")
        with patch.object(config, "game_root", return_value=self.source), \
                patch.object(slot_process, "_check_launcher"), patch.object(slot_process, "_images", return_value=peers):
            self.assertIsNone(slot_process.current(None))
            peers.append((self.exe, original))
            self.assertEqual(slot_process.current(None), original)
            # Updating the manifest cannot whitelist a changed executable.
            victim = peers[1][0]
            victim.write_bytes(b"!" + victim.read_bytes()[1:])
            manifest = roots[1] / "slot.json"
            row = json.loads(manifest.read_text(encoding="utf-8"))
            row["exe_sha256"] = hashlib.sha256(victim.read_bytes()).hexdigest()
            manifest.write_text(json.dumps(row), encoding="utf-8")
            with self.assertRaises(slot_process.Unverified):
                slot_process.current(None)

    def test_unknown_source_and_nested_parent_fail_before_copy(self):
        with self.assertRaises(ValueError):
            civ2slot.prepare(self.source, self.source / "Sound")
        self.exe.write_bytes(b"!" + self.original[1:])
        with self.assertRaises(ValueError):
            self.make()
        self.assertFalse(list(self.parent.iterdir()))

    def test_never_reuses_slot(self):
        first = self.make()
        profile = slot_profile.filename(first)
        preferences = b"[Civilization Gold]\r\nWindow Name=Custom\r\n"
        profile.write_bytes(preferences)
        with patch.object(civ2slot.secrets, "token_hex", return_value=first.name):
            with self.assertRaises(FileExistsError):
                self.make()
        self.assertEqual(profile.read_bytes(), preferences)
        self.assertEqual(json.loads((first / "slot.json").read_text())["slot"], first.name)

    def test_no_linked_assets_or_partial_slot(self):
        os.link(self.source / "CIV2.DAT", self.source / "Sound" / "linked.dat")
        with self.assertRaises(config.GamePathError):
            self.make()
        self.assertFalse(list(self.parent.iterdir()))
