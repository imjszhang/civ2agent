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

from test_execution_archive import pack, append, encode, example
from test_session import recording_board
import civ2lifecycle as client
from civ2archive import inspect


def paused(*, city=False):
    files = pack()
    if city:
        append(files, 1, "intent", "close-once", command="close-city", args={"dialog_id":"window"})
        append(files, 1, "result", "close-once", command="close-city", dispatched=True, effect="applied",
               ok=True, action_applied=True, turn_before=1, turn_after=1, requires_response=False)
    else:
        append(files, 1, "intent", "move1", command="move", args={})
        append(files, 1, "result", "move1", command="move", dispatched=True, effect="applied")
    s = json.loads(files["session.json"])
    name = "pauses/" + 32 * "b" + ".json.gz"
    raw = files[name] = gzip.compress(files["snapshots/T0001.json"])
    for save in ("P0001.SAV", "P0001-12345678.SAV"):
        data = files["saves/" + save] = save.encode()
        s["save_receipts"][save] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    head = json.loads(files["executions/head.json"])
    s.update(lifecycle=1, status="paused", latest_save=save, instance_id="run",
             saved_seq=head["seq"], saved_hash=head["hash"],
             pause=dict(snapshot=name, turn=1, instance_id="run", save=save,
                        sha256=hashlib.sha256(raw).hexdigest(), **head))
    files["session.json"] = encode(s)
    return files


class TestLifecycleClient(unittest.TestCase):
    def test_window_chain_needs_the_exact_local_prefix_and_final_save(self):
        f = pack()
        append(f, 1, "intent", "advance", command="end-turn", args={})
        append(f, 1, "result", "advance", command="end-turn", effect="applied", dispatched=True)
        append(f, 2, "arrival", "advance", from_turn=1)
        state = dict(status="active", instance_id="run", game_pid=42, turn=1, saved_turn=1)
        base = dict(turn_before=2, turn_after=2, turn_advanced=False, dispatched=True, acknowledgement=False)
        steps = [("close-city", "old", "42-2", "42-3"), ("respond", "visit", "42-3", "42-4"),
                 ("close-city", "new", "42-4", "42-5"), ("respond", "final", "42-5", None)]
        for command, key, old, new in steps:
            first, final = key == "old", not new
            proof = dict(request_id=key, requests=["old"], final=final, target=old, dialog_id=new,
                         turn=2, instance_id="run", game_pid=42, command=command,
                         prev=json.loads(f["executions/head.json"])["hash"])
            def advisor(number):
                return dict(title="choose", text="", window=number, via="game", kind="list",
                            options=[dict(index=0, text="OK")])
            append(f, 2, "intent", key, command=command, args=dict(dialog_id=old),
                   snapshot=dict(recording_board(2), game_pid=42, dialog_id=old,
                                 city_window=None if command=="respond" else dict(city=1 if first else 9,
                                     name="old" if first else "new", modal=True),
                                 dialog=advisor(int(old[-1])) if command == "respond" else None))
            append(f, 2, "result", key, command=command, **base, ok=not first, raw_ok=not first,
                   dialog_id=new, requires_response=not final,
                   dialog=advisor(int(new[-1])) if new and key != "visit" else None,
                   city_window=dict(city=9, name="new", modal=True) if key == "visit" else None,
                   tax_window=None, error="modal_open" if first else None,
                   raw_error="modal_open" if first else None, effect="unknown" if first else "applied",
                   window_resolved=key=="new", action_applied=None if first else True)
            if final:
                append(f, 2, "resolution", "old", effect="unknown", observed_turn=2, evidence_request_id=key)
                head = json.loads(f["executions/head.json"])
                state.update(turn=2, saved_turn=2, saved_seq=head["seq"], saved_hash=head["hash"], latest_save="T0002.SAV")
            rows = client.archive.record_check.ordered_rows(f, "sample", mode="generic")
            def verify(proof, session):
                return client._verify_window_step(rows, proof, len(rows), "generic", session)
            verify(proof, state)
            for change in [dict(prev="other"), dict(request_id="none"), dict(target="42-8"), dict(requests=["wrong"])]:
                with self.assertRaises(ValueError):
                    verify(dict(proof, **change), state)
            if final:
                with self.assertRaises(ValueError):
                    verify(proof, dict(state, saved_hash="other"))

    def test_overlapping_closes_replay_every_link_and_ordered_resolution(self):
        files = pack()
        append(files, 1, "intent", "advance", command="end-turn", args={})
        append(files, 1, "result", "advance", command="end-turn", effect="applied", dispatched=True)
        append(files, 2, "arrival", "advance", from_turn=1)
        session = dict(status="active", instance_id="run", game_pid=42, turn=1, saved_turn=1)
        before = dict(dialog=None, city_window=dict(city=3, name="first", modal=True), tax_window=None, dialog_id="42-2")
        requests = []
        for i in range(6):
            close, final, key = i % 2 == 0, i == 5, f"req{i}"
            command = "close-city" if close else "respond"
            view = dict(dialog=None, city_window=None, tax_window=None, dialog_id=None if final else f"42-{i+3}")
            if close:
                requests.append(key)
                view.update(dialog=dict(via="game", kind="list", title="advisor", text="", window=11+i, options=[dict(index=0, text="visit")]),
                            city_window=dict(city=None, name=None, modal=True))
            elif not final:
                view.update(city_window=dict(city=4+i, name=f"new{i}", modal=True))
            proof = dict(requests=requests.copy(), request_id=key, command=command, target=before["dialog_id"],
                         dialog_id=view["dialog_id"], final=final, turn=2, game_pid=42, instance_id="run",
                         prev=json.loads(files["executions/head.json"])["hash"])
            append(files, 2, "intent", key, command=command, args=dict(dialog_id=proof["target"]),
                   snapshot=dict(recording_board(2), **before, game_pid=42))
            append(files, 2, "result", key, command=command, **view, turn_before=2, turn_after=2, turn_advanced=False,
                   dispatched=True, acknowledgement=False, requires_response=not final, ok=not close, raw_ok=not close,
                   window_resolved=False, error="modal_open" if close else None, raw_error="modal_open" if close else None,
                   effect="unknown" if close else "applied", action_applied=None if close else True)
            if final:
                for request in requests:
                    append(files, 2, "resolution", request, evidence_request_id=key, effect="unknown", observed_turn=2)
                head = json.loads(files["executions/head.json"])
                session.update(turn=2, saved_turn=2, saved_seq=head["seq"], saved_hash=head["hash"], latest_save="T0002.SAV")
            rows = client.archive.record_check.ordered_rows(files,"sample",mode="generic")
            def verify(data, p=proof):
                client._verify_window_step(data,p,len(data),"generic",session)
            verify(rows)
            if len(requests)>1:
                for wrong in [requests[::-1], requests[:-1], requests+[key], ["bad",*requests[1:]]]:
                    with self.assertRaises(ValueError):
                        verify(rows,dict(proof,requests=wrong))
            before=view
        for index,change in [(2,dict(source="page")), (4,dict(command="rates")), (5,dict(args=dict(dialog_id="42-88"))),
                             (6,dict(effect="partial")), (8,dict(window_resolved=True)), (8,dict(dispatched=False)),
                             (8,dict(turn_after=3)), (10,dict(city_window=dict(city=3,name="other",modal=True))),
                             (12,dict(acknowledgement=True)), (-1,dict(evidence_request_id="req0")),
                             (-2,dict(request_id="req4")), (-3,dict(effect="applied"))]:
            with self.subTest(index=index, change=change), self.assertRaises(ValueError):
                altered=rows.copy()
                altered[index]=dict(rows[index],**change)
                verify(altered)
        with self.assertRaises(ValueError):
            verify(rows[:-1])

    def test_archive_digest_matches_player_digest_even_when_slot_spaces_overlap(self):
        board = dict(player_view=1, game_pid=42, background=True, desktop_paused=False,
                     cities=[dict(id=36, index=0, name="北京")], units=[dict(id=7, index=0, home=0)],
                     active_unit=0, move_unit=3, notice=None)
        # Same hash as the public, re-numbered observation in client-package.test.mjs.
        self.assertEqual(client._pause_digest(board),
                         "1c9dca4b72c78dc8463c0b80123c6b2c244a916e0fdcc8890ab56da3126c874c")
        self.assertEqual(board["units"][0]["home"], 0)
        command = dict(shortcut="r", caption="铺设道路(R)", enabled=True, action="road")
        controls = dict(wait_at_turn_end=True, commands=[command])
        self.assertEqual(client._pause_digest(dict(board, human_turn=True, turn_controls=controls)),
                         "7cf8d02574e6bc14ff75cfc8682109ff5d3c1b6afe19f5151a631b727564cbe9")

    def test_admin_role_is_required_before_any_mcp_call(self):
        with patch.object(client, "build_opener") as transport:
            http = transport.return_value
            role = http.open.return_value.__enter__.return_value
            role.status, role.headers = 204, {"X-Civ2-Access": "player"}
            with self.assertRaisesRegex(ValueError, "wrong role"):
                client.preflight("http://pc", "admin", dict(record_mode="generic"))
            self.assertEqual(http.open.call_count, 1)
            self.assertEqual(http.open.call_args.args[0].get_method(), "HEAD")

    def test_preflight_checks_public_execution_catalog_without_writes(self):
        names = """server_info lifecycle_control read_game read_record pack_game list_games game_status claim release
            start_game resume_game recover_game close_game list_saves state status dialog
            end-turn found-city move goto close-city respond activate order produce rates labor revolt""".split()
        calls = []
        replies = dict(server_info=dict(ok=True, protocol=6, execution_records=2, lifecycle_receipts=1, game_reports=2, lease_timing=1, turn_progress=1, action_paths=1, tools=names),
                       read_game=dict(ok=True, busy=False, holder=None, source=None),
                       game_status=dict(ok=False, error="illegal", reason="没有进行中的游戏局"))

        def rpc(method, params):
            if method == "tools/list":
                return dict(tools=[dict(name=name) for name in names])
            self.assertEqual(method, "tools/call")
            calls.append(params["name"])
            return dict(content=[dict(text=json.dumps(replies[params["name"]]))])

        def probe():
            with patch.object(client, "_admin", return_value=nullcontext(rpc)):
                return client.preflight("http://pc", "admin", dict(record_mode="generic"))

        self.assertEqual(probe(), dict(role="admin", protocol=6, execution_records=2, lifecycle_receipts=1, game_reports=2, lease_timing=1, turn_progress=1, action_paths=1, tools=len(names),
                                       active=False, held=False, busy=False))
        self.assertEqual(calls, ["server_info", "read_game", "game_status"])
        with patch.dict(replies["server_info"], turn_controls=1):
            self.assertEqual(probe()["turn_controls"], 1)
        calls.clear()
        with patch.object(client, "_admin", return_value=nullcontext(rpc)):
            for missing in ({}, dict(record_mode="private")):
                with self.assertRaisesRegex(ValueError, "unsupported record mode"):
                    client.preflight("http://pc", "admin", missing)
            for mode in ("generic", "managed"):
                self.assertEqual(client.preflight("http://pc", "admin", dict(record_mode=mode))["execution_records"], 2)
            with self.assertRaisesRegex(ValueError, "unexpected preflight fields"):
                client.preflight("http://pc", "admin", dict(record_mode="managed", rule="secret"))
            self.assertNotIn("read_rule", calls)
            self.assertNotIn("read_guide", calls)
        replies["read_game"].update(holder="another", source="page")
        replies["game_status"] = dict(ok=True, session=dict(id="unrelated"))
        self.assertTrue(probe()["held"])
        self.assertTrue(probe()["active"])
        for field, update in [("server_info", dict(protocol=5)), ("server_info", dict(turn_records=1)),
                              ("server_info", dict(execution_records=None)),
                              ("server_info", dict(turn_controls=True)),
                              ("server_info", dict(turn_controls=2)),
                              ("server_info", dict(turn_controls=None)),
                              ("server_info", dict(turn_progress=None)),
                              ("server_info", dict(turn_progress=True)),
                              ("server_info", dict(turn_progress=2)),
                              ("server_info", dict(action_paths=None)),
                              ("server_info", dict(action_paths=True)),
                              ("server_info", dict(action_paths=2)),
                              ("server_info", dict(lease_timing=None)),
                              ("server_info", dict(lease_timing=True)),
                              ("server_info", dict(lease_timing=2)),
                              ("server_info", dict(game_reports=None)),
                              ("server_info", dict(game_reports=True)),
                              ("server_info", dict(lifecycle_receipts=None)),
                              ("server_info", dict(lifecycle_receipts=True)),
                              ("game_status", dict(ok=False, error="unavailable"))]:
            with self.subTest(field=field), patch.dict(replies[field], update), self.assertRaises(ValueError):
                probe()
        for old in ("get_context", "write_notes", "write_strategy", "read_rule", "list_guides"):
            names.append(old)
            with self.subTest(tool=old), self.assertRaisesRegex(ValueError, "unsupported gateway"):
                probe()
            names.pop()
        names.remove("lifecycle_control")
        with self.assertRaisesRegex(ValueError, "missing lifecycle tools"):
            probe()

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_offline_verification_matches_every_anchor_and_never_fetches(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with patch.object(client.archive, "fetch", return_value=(paused(), "a")):
                receipt = client.sync("url", "token", dict(id="sample", title="test", record_mode="generic"), root, "pc")
            anchor = dict(id="sample", title="test", created=receipt["created"], version=receipt["version"],
                          turn=1, sequence=2, record_mode="generic", hash=receipt["executions"]["hash"], latest_save="P0001-12345678.SAV",
                          instance_id="run", state_sha256=receipt["pause_state_sha256"])
            with patch.object(client.archive, "fetch", side_effect=AssertionError):
                files = client.archive.read_version(root, "sample")[1]
                board = client.archive.pause_snapshot(files, receipt["pause"]["snapshot"])
                board.pop("notice")
                self.assertEqual(client.verify_local(root, anchor, "pc"),
                                 dict(ok=True, status="paused", pause=receipt["pause"],
                                      pause_state_sha256=receipt["pause_state_sha256"],
                                      pause_continuity_sha256=client._pause_digest(board),
                                      save_sha256=hashlib.sha256(files["saves/" + anchor["latest_save"]]).hexdigest(),
                                      **{k: v for k, v in anchor.items() if k not in ("record_mode", "state_sha256")}))
                with self.assertRaisesRegex(ValueError, "pause point mismatch"):
                    client.verify_local(root, {**anchor, "state_sha256":None}, "pc")
                with self.assertRaises(ValueError):
                    client.verify_local(root, anchor, "different")
                for field in anchor:
                    with self.subTest(field=field), self.assertRaises((ValueError, OSError)):
                        client.verify_local(root, {**anchor, field: "wrong"}, "pc")
                (root / "games/sample/saves/T0001.SAV").write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                    client.verify_local(root, anchor, "pc")

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_interrupted_ancestor_uses_its_own_version_and_verifies_the_immutable_prefix(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            files = paused(city=True)
            payload = dict(id="sample", title="test", record_mode="generic")
            files["log.jsonl"] = b'{}\n'
            with patch.object(client.archive, "fetch", return_value=(files, "a")):
                r = client.sync("url", "token", payload, root, "pc")
            point = dict(payload, created=r["created"], version=r["version"], latest_save=r["latest_save"],
                         turn=1, sequence=2, hash=r["executions"]["hash"], instance_id="run",
                         state_sha256=r["pause_state_sha256"], shutdown=dict(sequence=0,request_id="close-once"))
            old = client.verify_local(root, point, "pc")
            self.assertEqual(old["save_sha256"], r["save_sha256"])
            self.assertNotEqual(old["pause_continuity_sha256"], old["pause_state_sha256"])
            link = root / "games/sample"
            ancestor = link.resolve()
            append(files, 1, "intent", "move-next", command="move", args={}, instance_id="next")
            append(files, 1, "result", "move-next", command="move", dispatched=True,
                   effect="applied", instance_id="next")
            s = json.loads(files["session.json"])
            s.update(instance_id="next", status="active", updated="c")
            files["session.json"] = encode(s)
            files["log.jsonl"] += b'{"next":true}\n'
            with patch.object(client.archive, "fetch", return_value=(files,"b")):
                latest = client.sync("url", "token", payload, root, "pc")
            destination = link.resolve()
            self.assertNotEqual(ancestor, destination)
            self.assertNotEqual(r["version"], latest["version"])
            with patch.object(client.archive, "fetch", side_effect=AssertionError):
                with self.assertRaisesRegex(ValueError, "resume point mismatch"):
                    client.verify_local(root, point, "pc")
                pinned = dict(point, historical=True)
                self.assertEqual(client.verify_local(root, pinned, "pc"), old)
                self.assertEqual(link.resolve(), destination)
                clean_pause = {k:v for k,v in pinned.items() if k!="shutdown"}
                self.assertEqual(client.verify_local(root, clean_pause, "pc"), old)
                self.assertEqual(link.resolve(), destination)
                with self.assertRaisesRegex(ValueError, "invalid historical verification flag"):
                    client.verify_local(root, dict(clean_pause, historical=1), "pc")
                for name in ("..","../escape","a/b","",latest["version"]):
                    with self.assertRaises(ValueError):
                        client.verify_local(root, dict(pinned,version=name), "pc")
                (ancestor.parent.parent/"alias").symlink_to(ancestor.parent)
                with self.assertRaisesRegex(ValueError, "version path"):
                    client.verify_local(root, dict(pinned,version="alias"), "pc")
                # Rehash a modified current log. Both manifests are now valid
                # by themselves, but the current archive lost its original prefix.
                manifest = destination.parent/"manifest.json"
                files["log.jsonl"] = b'{"next":true}\n'
                (destination/"log.jsonl").write_bytes(files["log.jsonl"])
                manifest.write_bytes(encode(dict(json.loads(manifest.read_bytes()),files=client.archive.manifest(files))))
                with self.assertRaisesRegex(ValueError, "historical log conflict"):
                    client.verify_local(root, pinned, "pc")
                self.assertEqual(link.resolve(), destination)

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

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_offline_shutdown_rejects_missing_extra_or_misbound_actions(self):
        with tempfile.TemporaryDirectory() as temp:
            files = paused(city=True)
            root = Path(temp)
            with patch.object(client.archive, "fetch", return_value=(files, "a")):
                receipt = client.sync("url", "token", dict(id="sample", title="test", record_mode="generic"), root, "pc")
            anchor = dict(id="sample", title="test", created=receipt["created"], version=receipt["version"],
                          turn=1, sequence=2, record_mode="generic", hash=receipt["executions"]["hash"],
                          latest_save=receipt["latest_save"], instance_id="run", state_sha256=receipt["pause_state_sha256"])
            with patch.object(client.archive, "fetch", side_effect=AssertionError):
                valid = dict(sequence=0, request_id="close-once")
                self.assertTrue(client.verify_local(root, dict(anchor, shutdown=valid), "pc")["ok"])
                for bad in (dict(sequence=0), dict(sequence=0, request_id="not-original"),
                            dict(valid,sequence=1), dict(valid,sequence=-1), dict(valid,sequence=False)):
                    with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "shutdown"):
                        client.verify_local(root, dict(anchor, shutdown=bad), "pc")

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_offline_pause_compares_the_view_even_after_checksums_are_recomputed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            files = paused()
            with patch.object(client.archive, "fetch", return_value=(files, "a")):
                receipt = client.sync("url", "token", dict(id="sample", title="test", record_mode="generic"), root, "pc")
            anchor = dict(id="sample", title="test", created=receipt["created"], version=receipt["version"],
                          turn=1, sequence=2, record_mode="generic", hash=receipt["executions"]["hash"],
                          latest_save=receipt["latest_save"], instance_id="run", state_sha256=receipt["pause_state_sha256"])
            data = (root / "games/sample").resolve()
            manifest = data.parent / "manifest.json"
            local = json.loads(manifest.read_bytes())
            session = json.loads(files["session.json"])
            name = session["pause"]["snapshot"]
            board = client.archive.pause_snapshot(files, name)
            board["civ"]["gold"] += 1
            files[name] = gzip.compress(encode(board))
            session["pause"]["sha256"] = hashlib.sha256(files[name]).hexdigest()
            files["session.json"] = encode(session)
            for key in (name, "session.json"):
                (data / key).write_bytes(files[key])
            manifest.write_bytes(encode(dict(local,files=client.archive.manifest(files))))
            with self.assertRaisesRegex(ValueError, "pause point mismatch"):
                client.verify_local(root, anchor, "pc")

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
        args = dict(id="sample", title="test", turn=1, sequence=3, record_mode="generic", phase="preflight")
        files = example()
        self.assertEqual(client.archive.record_check.validate(files, "sample", mode="generic")["pending"], 0)
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "outcome pending"):
                client.sync("url", "token", args, Path(temp), "test")
            self.assertFalse((Path(temp) / "games/sample").exists())

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_labor_refusal_only_syncs_the_active_process_and_bound_attempt(self):
        files = pack()
        session = dict(json.loads(files["session.json"]), game_pid=42, instance_id="run", record_mode="managed")
        target = dict(city=3, x=1, y=3, assignment="entertain")
        attempt = dict(target, v=2, turn=1, game_pid=42, stage="ready", closed=True, input="none")
        append(files, 1, "intent", "adjust", command="labor", args=target, action_digest="a"*64)
        append(files, 1, "result", "adjust", command="labor", dispatched=False, ok=False, raw_ok=False,
               action_applied=False, acknowledgement=False, requires_response=False, turn_advanced=False,
               turn_before=1, turn_after=1, dialog_id=None, dialog=None, city_window=None, tax_window=None,
               error="labor_blocked", raw_error="game_fault", labor_verified=True, effect="blocked",
               action_path="game_resources", labor_attempt=attempt)
        proof = dict(request_id="adjust", instance_id="run", action_digest="a"*64, prev="", command="labor",
                     turn=1, labor={k: v for k, v in attempt.items() if k != "city"})
        args = dict(id="sample", title="test", turn=1, sequence=2, record_mode="managed", phase="record",
                    refusal=proof)
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            root = Path(temp)
            files["session.json"] = encode(dict(session, game_pid=43))
            with self.assertRaisesRegex(ValueError, "wrong labor process"):
                client.sync("url", "token", args, root, "test")
            files["session.json"] = encode(session)
            for changes in (dict(v=True), dict(closed=1), dict(turn=1.0), dict(city=3), dict(stage="point")):
                wrong = dict(proof, labor=dict(proof["labor"], **changes))
                with self.subTest(changes=changes), self.assertRaises(client.InterfaceProofError):
                    client.sync("url", "token", dict(args, refusal=wrong), root, "test")
            self.assertFalse((root / "games/sample").exists())
            receipt = client.sync("url", "token", args, root, "test")
            self.assertEqual(receipt["verified_refusal"], "adjust")
            self.assertEqual(receipt["executions"]["seq"], 2)

    def test_generic_slot_labor_refusal_needs_the_same_logged_visit(self):
        session = dict(id="s", instance_id="i", record_mode="generic")
        target = dict(city=3, x=1, y=3, assignment="entertain")
        attempt = dict(target, v=2, turn=89, game_pid=42, stage="ready", closed=True, input="none")
        proof = dict(request_id="r", turn=89, labor={k: v for k, v in attempt.items() if k != "city"})
        result = dict(labor_attempt=attempt, error="labor_blocked", labor_verified=True, dispatched=False,
                      effect="blocked", raw_error="game_fault")
        req = dict(name="labor", expected_pid=42, expected_turn=89, **target)
        log = dict(request_id="r", command="labor", session_id="s", instance_id="i",
                   request=req, response=dict(result, game_pid=42, record_seq=2))

        def verify(*entries):
            files = {"log.jsonl": b"".join(encode(e) + b"\n" for e in entries)}
            client._labor_process(session, files, proof, 2, result)

        verify(log)
        for bad in ([], [log, log], [dict(log, request_id="old")], [dict(log, instance_id="other")],
                    [dict(log, request=dict(req, expected_pid=43))], [dict(log, request=dict(req, city=2))],
                    [dict(log, response=dict(log["response"], record_seq=4))],
                    [dict(log, response=dict(log["response"], labor_verified=1))]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                verify(*bad)

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_rejected_ui_does_not_certify_or_discard_the_raw_chain(self):
        f = example()
        f["session.json"] = encode(dict(json.loads(f["session.json"]), game_pid=42, instance_id="run"))
        args = dict(id="sample", title="test", turn=1, sequence=3, record_mode="generic",
                    created="a", game_pid=42, instance_id="run", phase="evidence")
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(f, "a")), \
                patch.object(client.archive.time, "sleep"):
            root = Path(temp)
            def sync(**values):
                return client.sync("url", "token", {**args, **values}, root, "test")
            with self.assertRaises(client.InterfaceProofError):
                sync(phase="record", modal_step={})
            for patch_ in [dict(game_pid=55),dict(instance_id="x"),dict(created="b"),
                           dict(sequence=4),dict(turn=2),dict(refusal={})]:
                with self.assertRaises(ValueError):
                    sync(**patch_)
            self.assertFalse((root / "games/sample").exists())
            receipt = sync()
            self.assertTrue(receipt["raw_only"])
            self.assertFalse(any(k.startswith("verified_") for k in receipt))
            self.assertEqual(receipt["executions"]["seq"], 3)
            self.assertEqual(client.archive.read_version(root, "sample")[1], f)
            with self.assertRaisesRegex(ValueError, "outcome pending"):
                sync(phase="handoff")

    @unittest.skipUnless(os.name == "posix", "Mac archive")
    def test_receipt_and_rewrite(self):
        files = paused()
        args = dict(id="sample", title="test", turn=1, sequence=2, record_mode="generic")
        with tempfile.TemporaryDirectory() as temp, patch.object(client.archive, "fetch", return_value=(files, "a")), \
                patch.object(client.archive.time, "sleep"):
            root = Path(temp)
            receipt = client.sync("url", "token", args, root, "test")
            self.assertNotIn("decisions", receipt)
            self.assertEqual(receipt["executions"]["seq"], 2)
            for field in ("planTurn", "marker"):
                with self.assertRaises(ValueError):
                    client.sync("url", "token", {**args, field: 1}, root, "test")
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
                client.control("http://pc", "admin", {"op": "grant", "record_mode": "generic"})
            self.assertEqual(http.open.call_count, 1)
