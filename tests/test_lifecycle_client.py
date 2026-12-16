"""Trusted local lifecycle client. No real credentials, server or native game."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from contextlib import nullcontext
from unittest.mock import patch

from test_decision_archive import pack, plan, encode, example
import civ2lifecycle as client
from civ2archive import inspect


def paused():
    files = pack()
    plan(files, 1)
    s = json.loads(files["session.json"])
    name = "pauses/" + 32 * "b" + ".json.gz"
    raw = files[name] = gzip.compress(files["snapshots/T0001.json"])
    for save in ("P0001.SAV", "P0001-12345678.SAV"):
        data = files["saves/" + save] = save.encode()
        s["save_receipts"][save] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    s.update(lifecycle=1, status="paused", latest_save=save, instance_id="run",
             pause=dict(snapshot=name, turn=1, instance_id="run", save=save,
                        sha256=hashlib.sha256(raw).hexdigest(), **json.loads(files["agent/decisions/head.json"])))
    files["session.json"] = encode(s)
    files["agent/strategy/T0001.md"] = b"a\r\nb"
    files["agent/notes.md"] = b"handoff-1"
    return files


class TestLifecycleClient(unittest.TestCase):
    def test_archive_digest_matches_player_digest_even_when_slot_spaces_overlap(self):
        board = dict(player_view=1, game_pid=42, background=True, desktop_paused=False,
                     cities=[dict(id=36, index=0, name="北京")], units=[dict(id=7, index=0, home=0)],
                     active_unit=0, move_unit=3, notice=None)
        # Same hash as the public, re-numbered observation in client-package.test.mjs.
        self.assertEqual(client._pause_digest(board),
                         "1c9dca4b72c78dc8463c0b80123c6b2c244a916e0fdcc8890ab56da3126c874c")
        self.assertEqual(board["units"][0]["home"], 0)

    def test_admin_role_is_required_before_any_mcp_call(self):
        with patch.object(client, "build_opener") as transport:
            http = transport.return_value
            role = http.open.return_value.__enter__.return_value
            role.status, role.headers = 204, {"X-Civ2-Access": "player"}
            with self.assertRaisesRegex(ValueError, "wrong role"):
                client.preflight("http://pc", "admin", {})
            self.assertEqual(http.open.call_count, 1)
            self.assertEqual(http.open.call_args.args[0].get_method(), "HEAD")

    def test_preflight_checks_catalog_and_library_without_writes(self):
        names = """server_info lifecycle_control read_game list_games game_status claim release
            start_game resume_game recover_game close_game list_saves get_context write_notes
            write_strategy read_record state status dialog list_guides read_guide list_rules read_rule
            end-turn found-city move goto close-city respond activate order produce rates revolt""".split()
        calls = []
        replies = dict(server_info=dict(ok=True, protocol=6, turn_records=1, tools=names),
                       read_game=dict(ok=True, busy=False, holder=None, source=None),
                       game_status=dict(ok=False, error="illegal", reason="没有进行中的游戏局"),
                       read_guide=dict(ok=True, text="private guide"), read_rule=dict(ok=True, text="private rule"))

        def rpc(method, params):
            if method == "tools/list":
                return dict(tools=[dict(name=name) for name in names])
            self.assertEqual(method, "tools/call")
            calls.append(params["name"])
            return dict(content=[dict(text=json.dumps(replies[params["name"]]))])

        def probe():
            with patch.object(client, "_admin", return_value=nullcontext(rpc)):
                return client.preflight("http://pc", "admin", dict(guide="g", rule="r"))

        self.assertEqual(probe(), dict(role="admin", protocol=6, turn_records=1, tools=len(names),
                                       active=False, held=False, busy=False))
        self.assertEqual(calls, ["server_info", "read_guide", "read_rule", "read_game", "game_status"])
        calls.clear()
        with patch.object(client, "_admin", return_value=nullcontext(rpc)):
            with self.assertRaisesRegex(ValueError, "missing execution"):
                client.preflight("http://pc", "admin", dict(record_mode="generic"))
            replies["server_info"]["execution_records"] = 2
            for mode in ("generic", "managed"):
                self.assertEqual(client.preflight("http://pc", "admin", dict(record_mode=mode))["execution_records"], 2)
            with self.assertRaisesRegex(ValueError, "unexpected host strategy"):
                client.preflight("http://pc", "admin", dict(record_mode="managed", rule="secret"))
            self.assertNotIn("read_rule", calls)
            self.assertNotIn("read_guide", calls)
        replies["read_game"].update(holder="another", source="page")
        replies["game_status"] = dict(ok=True, session=dict(id="unrelated"))
        self.assertTrue(probe()["held"])
        self.assertTrue(probe()["active"])
        for field, update in [("server_info", dict(protocol=5)), ("server_info", dict(turn_records=0)),
                              ("read_guide", dict(text=" ")), ("read_rule", dict(ok=False)),
                              ("game_status", dict(ok=False, error="unavailable"))]:
            with self.subTest(field=field), patch.dict(replies[field], update), self.assertRaises(ValueError):
                probe()
        names.remove("lifecycle_control")
        with self.assertRaisesRegex(ValueError, "missing lifecycle tools"):
            probe()

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_offline_verification_matches_every_anchor_and_never_fetches(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with patch.object(client.archive, "fetch", return_value=(paused(), "a")):
                receipt = client.sync("url", "token", dict(id="sample", title="test"), root, "pc")
            anchor = dict(id="sample", title="test", created=receipt["created"], version=receipt["version"],
                          turn=1, sequence=1, hash=receipt["decisions"]["hash"], latest_save="P0001-12345678.SAV",
                          instance_id="run")
            with patch.object(client.archive, "fetch", side_effect=AssertionError):
                self.assertEqual(client.verify_local(root, anchor, "pc"), dict(ok=True, status="paused", **anchor))
                with self.assertRaises(ValueError):
                    client.verify_local(root, anchor, "different")
                for field in anchor:
                    with self.subTest(field=field), self.assertRaises((ValueError, OSError)):
                        client.verify_local(root, {**anchor, field: "wrong"}, "pc")
                (root / "games/sample/saves/T0001.SAV").write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                    client.verify_local(root, anchor, "pc")

    @unittest.skipUnless(os.name == "posix", "POSIX links")
    def test_refuse_credential_symlink(self):
        with tempfile.TemporaryDirectory() as temp:
            secret = Path(temp) / "secret"
            secret.write_text("stub\n")
            link = Path(temp) / "link"
            link.symlink_to(secret)
            self.assertEqual(client._credential(secret), "stub")
            with self.assertRaisesRegex(ValueError, "credential"):
                client._credential(link)

    def test_latest_pause_and_anchor(self):
        files = paused()
        self.assertEqual(inspect(files, "sample", "test")["latest_save"], "P0001-12345678.SAV")
        for edit in [dict(hash="c"*64), dict(seq=0, hash=""), dict(save="P0001.SAV"),
                     dict(turn=2), dict(instance_id="old"), dict(snapshot="snapshots/T0001.json")]:
            session = json.loads(files["session.json"])
            session["pause"].update(edit)
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                inspect({**files, "session.json": encode(session)}, "sample", "test")
        for key in ["saves/P0001.SAV", "pauses/" + 32*"b" + ".json.gz"]:
            with self.subTest(key=key), self.assertRaises((ValueError, OSError)):
                inspect({**files, key: b"broken"}, "sample", "test")

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_result_row_does_not_settle_an_unknown_dispatch(self):
        args = dict(id="sample", title="test", turn=1, sequence=4, phase="preflight")
        files = example()
        self.assertEqual(client.archive.record_check.validate(files, "sample")["pending"], 0)
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "outcome pending"):
                client.sync("url", "token", args, Path(temp), "test")
            self.assertFalse((Path(temp) / "games/sample").exists())

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_receipt_and_rewrite(self):
        files = paused()
        args = dict(id="sample", title="test", turn=1, sequence=1, planTurn=1, marker="handoff-1")
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            root = Path(temp)
            receipt = client.sync("url", "token", args, root, "test")
            self.assertTrue(receipt["notes_verified"])
            self.assertEqual(receipt["strategy_sha256"], hashlib.sha256(b"a\nb").hexdigest())
            self.assertEqual(receipt["version"], (root / "games/sample").resolve().parent.name)
            s = json.loads(files["session.json"])
            name = s["pause"]["snapshot"]
            files[name] = gzip.compress(files["snapshots/T0001.json"] + b" ")
            s["pause"]["sha256"] = hashlib.sha256(files[name]).hexdigest()
            files["session.json"] = encode(s)
            with self.assertRaisesRegex(ValueError, "historical snapshot"):
                client.sync("url", "token", args, root, "test")
            self.assertEqual(receipt["pause"], json.loads((root / "games/sample/session.json").read_bytes())["pause"])

    def test_no_retry_on_control_failure(self):
        with patch.object(client, "build_opener") as transport:
            http = transport.return_value
            http.open.side_effect = TimeoutError()
            with self.assertRaises(TimeoutError):
                client.control("http://pc", "admin", {"op": "grant"})
            self.assertEqual(http.open.call_count, 1)
