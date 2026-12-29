"""Trusted client for lifecycle control and verified local receipts. Never run in a player workspace."""

import argparse
from contextlib import contextmanager, suppress
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

import civ2archive as archive
from civ2archive import require
from civ2lib import modal, terminal


@contextmanager
def _admin(url, token):
    http = build_opener(ProxyHandler({}), archive.NoRedirect())
    endpoint = url.rstrip("/") + "/mcp"
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
               "Accept": "application/json, text/event-stream"}
    with http.open(Request(endpoint, headers=headers, method="HEAD"), timeout=10) as role:
        require(role.status == 204 and role.headers.get("X-Civ2-Access") == "admin", "wrong role")

    def rpc(method, params):
        message = dict(jsonrpc="2.0", method=method, params=params)
        notify = method == "notifications/initialized"
        if not notify:
            message["id"] = uuid4().hex
        with http.open(Request(endpoint, json.dumps(message).encode(), headers), timeout=45) as res:
            if notify:
                return
            require(res.status == 200, "MCP transport failed")
            if method == "initialize":
                sid = res.headers.get("Mcp-Session-Id")
                require(sid, "missing MCP session")
                headers["Mcp-Session-Id"] = sid
            if res.headers.get_content_type() == "text/event-stream":
                replies = (json.loads(line[5:]) for line in res if line.startswith(b"data:"))
            else:
                replies = [json.load(res)]
            for reply in replies:
                if reply.get("id") == message["id"] and "result" in reply:
                    return reply["result"]
        raise ValueError("missing MCP reply")

    try:
        init = rpc("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                                     clientInfo=dict(name="civ2-lifecycle", version="2")))
        headers["MCP-Protocol-Version"] = init["protocolVersion"]
        rpc("notifications/initialized", {})
        yield rpc
    finally:
        if "Mcp-Session-Id" in headers:
            with suppress(OSError):
                http.open(Request(endpoint, headers=headers, method="DELETE"), timeout=5).close()


def _call(rpc, name, /, **arguments):
    result = rpc("tools/call", dict(name=name, arguments=arguments))
    reply = json.loads(result["content"][0]["text"])
    require(type(reply.get("ok")) is bool, "invalid MCP response")
    return reply


def control(url, token, payload):
    """One RPC per invocation. In particular, never retry an uncertain write."""
    if payload.get("op") == "grant":
        _mode(payload)
    with _admin(url, token) as rpc:
        return _call(rpc, "lifecycle_control", **payload)


def _mode(payload):
    mode = payload.get("record_mode")
    require(mode in archive.record_check.MODES, "unsupported record mode")
    return mode


def _format(session, mode):
    archive.record_check.version(session)
    require(session["record_mode"] == mode, "wrong record mode")


def preflight(url, token, payload):
    """Read-only capability check. Do not echo private content or host state."""
    required = set("""
        server_info lifecycle_control read_game list_games game_status claim release
        start_game resume_game recover_game close_game list_saves state status dialog
        end-turn found-city move goto close-city respond activate order produce rates labor revolt
    """.split())
    _mode(payload)
    require(payload.keys() == {"record_mode"}, "unexpected preflight fields")
    with _admin(url, token) as rpc:
        catalog = rpc("tools/list", {})
        names = {tool["name"] for tool in catalog["tools"]}
        require(required <= names, "missing lifecycle tools")
        info = _call(rpc, "server_info")
        require(info["ok"] and info["protocol"] == 6 and "turn_records" not in info
                and ("turn_controls" not in info or type(info["turn_controls"]) is int and info["turn_controls"] == 1)
                and type(info.get("turn_progress")) is int and info["turn_progress"] == 1
                and type(info.get("action_paths")) is int and info["action_paths"] == 1
                and type(info.get("lease_timing")) is int and info["lease_timing"] == 1
                and type(info.get("game_reports")) is int and info["game_reports"] == 2
                and type(info.get("lifecycle_receipts")) is int and info["lifecycle_receipts"] == 1
                and type(info.get("execution_records")) is int and info["execution_records"] == 2
                and set(info["tools"]) == names and not names.intersection(
                    {"get_context", "write_strategy", "write_notes", "list_guides", "read_guide", "list_rules", "read_rule"}),
                "unsupported gateway")
        view = _call(rpc, "read_game")
        require(view["ok"] and type(view["busy"]) is bool, "incomplete gateway state")
        held = view["holder"] is not None or view["source"] is not None
        game = _call(rpc, "game_status")
        idle = not game["ok"] and game.get("error") == "illegal" and (
            game.get("reason") or "").startswith("没有进行中的游戏局")
        busy = view["busy"] or game.get("error") == "busy"
        require(idle or game["ok"] or busy, "unknown game state")
        return dict(role="admin", protocol=6, execution_records=2, lifecycle_receipts=1, game_reports=2, lease_timing=1, turn_progress=1, action_paths=1, tools=len(names),
                    busy=busy, held=held, active=not idle, **({"turn_controls": 1} if "turn_controls" in info else {}))


def _pause_digest(state):
    """Match stateDigest using private slot spaces instead of player references."""
    board = {k: v for k, v in state.items() if k not in ("lease", "desktop_paused", "background")}
    require(board.get("player_view") == 1, "invalid pause player view")
    board.pop("game_pid")
    slots = {}
    for key in ("cities", "units"):
        table = state[key]
        refs = {row["index"]: i for i, row in enumerate(table, 1)}
        require(len(refs) == len(table) and all(type(n) is int and n >= 0 for n in refs)
                and len({row["id"] for row in table}) == len(table)
                and all(type(row["id"]) is int and row["id"] > 0 for row in table), "invalid entity")
        slots[key] = refs
        board[key] = [dict(row, id=i, index=i) for i, row in enumerate(table, 1)]
    for unit in board["units"]:
        if unit["home"] is not None:
            unit["home"] = slots["cities"][unit["home"]]
    if board["active_unit"] != -1:
        board["active_unit"] = slots["units"][board["active_unit"]]
    data = json.dumps(board, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def _verify_refusal(rows, proof, seq, mode, original=None):
    """Verify the new pair against the last synchronized prefix, including
    the registered digest when opaque player references were used."""
    pending = archive.record_check.unresolved(rows)
    require(len(rows) == seq and seq >= 2 and ([r["request_id"] for r in pending] == ([original] if original else [])),
            "unexpected execution prefix")
    intent, result = rows[-2:]
    require(intent["kind"] == "intent" and result["kind"] == "result"
            and intent["source"] == result["source"] == "mcp" and intent["prev"] == proof["prev"]
            and intent["request_id"] == proof["request_id"] and intent["command"] == proof["command"]
            and intent["turn"] == proof["turn"] and intent["instance_id"] == proof["instance_id"]
            and (mode != "managed" or intent["action_digest"] == proof["action_digest"]),
            "refusal mismatch")
    if proof["command"] == "labor":
        # The client sees an opaque city reference. The registered digest binds
        # that reference, while ordered_rows binds the native slot to the intent.
        attempt = result["labor_attempt"]
        require(not original and result.get("labor_verified") is True and
                archive.record_check.labor_proof(dict(proof["labor"], city=attempt["city"]), intent["args"]) and
                {k: v for k, v in attempt.items() if k != "city"} == proof["labor"],
                "labor refusal mismatch")
    else:
        require(result["expired_dialog_id"] == proof["expired_dialog_id"] and
                result["dialog_id"] == proof["dialog_id"], "window refusal mismatch")


def _labor_process(session, files, proof, seq, result):
    pid = proof["labor"]["game_pid"]
    if "game_pid" in session or session["record_mode"] != "generic":
        require(type(pid) is int and session.get("game_pid") == pid, "wrong labor process")
        return
    # A generic slot export deliberately drops its session PID. Bind the live
    # PID to the same CLI log entry, never to an older (possibly reloaded) save.
    entries = (json.loads(line, object_pairs_hook=archive.record_check.archive_object)
               for line in files["log.jsonl"].splitlines())
    hits = [e for e in entries if e.get("request_id") == proof["request_id"]]
    require(len(hits) == 1 and hits[0]["command"] == "labor" and hits[0]["session_id"] == session["id"]
            and hits[0]["instance_id"] == session["instance_id"], "missing labor log")
    req, r = hits[0]["request"], hits[0]["response"]
    require(type(pid) is int and req["expected_pid"] == r["game_pid"] == pid and r["record_seq"] == seq
            and req["expected_turn"] == proof["turn"] and req["name"] == "labor"
            and archive.record_check.labor_proof(r["labor_attempt"], req)
            and all(k in r and r[k] == result[k] and type(r[k]) is type(result[k])
                    for k in archive.record_check.RESULT if k in result), "wrong labor process")


def _verify_window_step(rows, proof, seq, mode, session):
    """Reconcile an outstanding effect against the exact local v2 suffix.
    The final save only closes the interaction, never the original effect."""
    final, turn, pid = proof["final"], proof["turn"], proof["game_pid"]
    requests, key = proof["requests"], proof["request_id"]
    require(isinstance(requests, list) and requests, "missing pending requests")
    n = 2 + (len(requests) if final else 0)
    require(type(final) is bool and type(pid) is int and type(turn) is int and len(rows) == seq and seq >= n + 1
            and session["status"] == "active" and session["instance_id"] == proof["instance_id"]
            and session["game_pid"] == pid and session["turn"] == session["saved_turn"] == turn - int(not final),
            "invalid window position")
    intent, result = rows[-n:][:2]
    require(isinstance(intent.get("snapshot"), dict), "missing window snapshot")
    snap = intent["snapshot"]
    require(intent["kind"] == "intent" and result["kind"] == "result" and intent["prev"] == proof["prev"]
            and intent["source"] == result["source"] == "mcp" and intent["request_id"] == result["request_id"] == key
            and intent["turn"] == result["turn"] == turn and intent["instance_id"] == proof["instance_id"]
            and intent["command"] == result["command"] == proof["command"]
            and intent["args"]["dialog_id"] == proof["target"] == snap["dialog_id"]
            and snap["turn"] == turn and snap["game_pid"] == pid and snap["in_game"] is True
            and (mode != "managed" or intent["action_digest"] == proof["action_digest"])
            and result["turn_before"] == result["turn_after"] == turn and result["turn_advanced"] is False
            and result["dispatched"] is True and result["acknowledgement"] is False
            and result["dialog_id"] == proof["dialog_id"] and result["requires_response"] is (not final)
            and not result.get("expired_dialog_id"), "window step mismatch")
    modal.checkpoint_chain(rows[:seq-n+2], requests, session["instance_id"], pid, turn, final=final)
    if final:
        require(all(end["kind"] == "resolution" and end["request_id"] == original and end["source"] == "mcp"
                    and end["instance_id"] == session["instance_id"] and end["turn"] == end["observed_turn"] == turn
                    and end["effect"] == "unknown" and end["evidence_request_id"] == key
                    for original, end in zip(requests, rows[seq-n+2:], strict=True))
                and session["saved_seq"] == seq and session["saved_hash"] == rows[-1]["hash"]
                and session["latest_save"] == f"T{turn:04}.SAV" and not archive.record_check.unresolved(rows),
                "unverified window resolution")


def _verify_turn(rows, step, seq, mode, session):
    """Corroborate one delayed arrival against the already mirrored prefix."""
    turn, origin = step["turn"], step["seq"]
    require(mode == "managed" and len(rows) == seq and seq > origin >= 2 and
            session["id"] == step["id"] and session["status"] == "active" and
            session["instance_id"] == step["instance_id"] and session["game_pid"] == step["game_pid"] and
            session["turn"] == session["saved_turn"] == turn and session["saved_seq"] < origin-1 and
            not session.get("progress_gap"), "wrong turn session")
    row = rows[-1]
    # ordered_rows already replays every intervening response/refusal and validates
    # the native key. Also bind that proof to the local intent and control event.
    require(row["kind"] == "arrival" and row["request_id"] == step["request"] and
            row["source"] == "mcp" and row["confirmed_by"] == step["request_id"] and
            row["instance_id"] == step["instance_id"] and row["turn_proof"]["game_pid"] == step["game_pid"] and
            row["turn"] == turn+1 and row["from_turn"] == turn and row["dialog_id"] == step["dialog_id"] and
            row["prev"] == step["prev"] and row["hash"] == step["record_hash"] and
            rows[origin-1]["kind"] == "result" and rows[origin-1]["request_id"] == step["request"] and
            rows[origin-2]["action_digest"] == step["action"] and not archive.record_check.unresolved(rows),
            "wrong turn receipt")


def _verify_pending_save(rows, step, seq, mode, session, files, modal_step):
    """Verify the arrival and the last applied action before allowing a fresh read.
    A timeout after SAVE was sent must never enter this path."""
    turn, pid, key = step["turn"], step["game_pid"], step["request_id"]
    advanced = step["advanced"]
    tag = f"T{turn:04d}.SAV"
    require(type(advanced) is bool and len(rows) == seq and type(pid) is int and
            session["id"] == step["id"] and session["instance_id"] == step["instance_id"] and
            session["game_pid"] == pid and session["status"] == "active" and not session.get("progress_gap") and
            session["turn"] == session["saved_turn"] == turn-1 and tag not in session["save_receipts"] and
            f"saves/{tag}" not in files and not archive.record_check.unresolved(rows), "wrong pending save")
    # ordered_rows validated the native progress key and rejects duplicate arrivals.
    arrival, = (r for r in rows if r["kind"] == "arrival" and r["turn"] == turn and
                r["instance_id"] == step["instance_id"])
    require(arrival["source"] == "mcp" and arrival["turn_proof"]["game_pid"] == pid and
            arrival.get("confirmed_by", arrival["request_id"]) == step["arrival"] and
            session["saved_seq"] < arrival["seq"] and (advanced or arrival["seq"] <= seq-2) and
            (not advanced or arrival["request_id"] == key and arrival["seq"] == seq-int(bool(modal_step))) and
            (not modal_step or advanced and modal_step["advanced"] and modal_step["request_id"] == key),
            "wrong pending arrival")
    stop = seq-int(advanced)-int(bool(modal_step))
    intent, result = rows[stop-2:stop]
    require(intent["kind"] == "intent" and result["kind"] == "result" and intent["prev"] == step["prev"] and
            intent["source"] == "mcp" and intent["instance_id"] == step["instance_id"] and
            intent["request_id"] == result["request_id"] == key and intent["command"] == step["command"] and
            intent["args"].get("dialog_id") == step.get("target") and
            (mode != "managed" or intent["action_digest"] == step["action_digest"]) and
            intent["turn"] == result["turn_before"] == turn-int(advanced) and result["turn_after"] == turn and
            result["turn_advanced"] is advanced and result["acknowledgement"] is False and
            result["ok"] is result["dispatched"] is result["action_applied"] is True and
            result["effect"] == step["effect"] and result["effect"] in ("applied", "partial") and
            result["dialog_id"] == step["dialog_id"] and result["requires_response"] is (step["dialog_id"] is not None),
            "wrong pending action")
    if not advanced:
        require(intent["snapshot"]["game_pid"] == pid and intent["snapshot"]["dialog_id"] == step["target"] and
                intent["command"] in ("respond", "close-city", "rates"), "wrong pending window")
    # Read-only probes may have been appended since the action. Correlate by
    # request id, not log position. A missing or duplicate receipt is ambiguous.
    entry, = (r for r in map(json.loads, files["log.jsonl"].splitlines()) if r.get("request_id") == key)
    out = entry["response"]
    cp = out["checkpoint"]
    require(entry["session_id"] == session["id"] and entry["instance_id"] == session["instance_id"] and
            entry["command"] == step["command"] and out["record_seq"] == seq and out["game_pid"] == pid and
            entry["request"].get("dialog_id") == intent["args"].get("dialog_id") and
            out["acknowledgement"] is False and not out.get("pending_action") and
            not out.get("unidentified_modal") and not cp.get("redirected") and
            not out.get("record_error") and all(out[k] == result[k] for k in
                ("ok", "dispatched", "action_applied", "effect", "turn_before", "turn_after", "turn_advanced",
                 "requires_response", "dialog_id")) and
            cp["stage"] == "pre_save" and cp["save_dispatched"] is False and cp["turn"] == turn and
            cp["ok"] is cp["verified"] is False and cp["pending"] is True and not cp.get("latest_save") and
            cp["error"] == step["error"] and cp["error"] in ("timeout", "not_your_turn", "modal_open"),
            "missing pre-save receipt")


def _verify_modal(rows, step, seq, mode, session, pending_save=False):
    turn = step["turn"]
    final, advanced = step["final"], step["advanced"]
    stop = seq-int(final)-int(advanced)
    require(mode == "managed" and len(rows) == seq and stop >= step["seq"] >= 2
            and session["id"] == step["id"] and session["status"] == "active"
            and session["instance_id"] == step["instance_id"] and session["game_pid"] == step["game_pid"]
            and session["turn"] == turn+int(advanced and not step["prompt"] and not pending_save), "wrong modal session")
    proof = dict(step, hash=rows[step["seq"]-1]["hash"])
    _, latest, page = modal.replay(rows, proof, final_turn=turn+int(advanced) if final else None,
                                   arrival_prompt=step["prompt"])
    intent, row = rows[stop-2:stop]
    require(not page and latest == step["request_id"] and intent["prev"] == step["prev"]
            and intent["action_digest"] == step["action_digest"] and row["dialog_id"] == step["dialog_id"]
            and intent["args"].get("dialog_id") == step.get("reply")
            and [r["request_id"] for r in archive.record_check.unresolved(rows)] == ([] if final else [step["request"]]),
            "modal response mismatch")
    if final:
        resolution = rows[-1]
        require(resolution["kind"] == "resolution" and resolution["request_id"] == step["request"]
                and resolution["evidence_request_id"] == latest and resolution["effect"] == "unknown"
                and resolution["source"] == "mcp" and resolution["observed_turn"] == turn+int(advanced),
                "missing modal resolution")
        if advanced:
            arrive = rows[-2]
            require(arrive["kind"] == "arrival" and arrive["source"] == "mcp" and arrive["request_id"] == latest
                    and arrive["turn"] == turn+1 and arrive["from_turn"] == turn and (step["prompt"] or pending_save or
                    session["saved_seq"] == seq and session["saved_hash"] == resolution["hash"]), "wrong arrival")


def _verify_protection(rows, mark, session, files):
    """Validate the page evidence independently. It never becomes a player decision."""
    proof, turn = mark["origin"], session["turn"]
    require(session["record_mode"] == "managed" and not session.get("progress_gap")
            and proof["id"] == session["id"] and proof["instance_id"] == session["instance_id"]
            and proof["game_pid"] == session["game_pid"] and mark["turn"] == turn
            and turn in (proof["turn"], proof["turn"]+1) and session["saved_turn"] == turn
            and len(rows) == mark["seq"] and mark["hash"] == rows[-1]["hash"]
            and not archive.record_check.unresolved(rows), "unverified protection position")
    _, last, page = modal.replay(rows, proof, final_turn=turn)
    end = rows[-1]
    require(page and last == mark["reply"] and end["source"] == "page" and end["kind"] == "resolution"
            and end["request_id"] == proof["request"] and end["evidence_request_id"] == last
            and end["turn"] == proof["turn"] and end["effect"] == "unknown" and end["observed_turn"] == turn,
            "unverified protection resolution")
    if turn != proof["turn"]:
        arrival = rows[-2]
        require(arrival["kind"] == "arrival" and arrival["source"] == "page" and arrival["request_id"] == last
                and arrival["from_turn"] == proof["turn"] and arrival["turn"] == turn
                and session["saved_seq"] == len(rows) and session["saved_hash"] == end["hash"]
                and session["latest_save"] == f"T{turn:04d}.SAV", "unverified protection arrival")
    if "close" in mark:
        records = [x for x in map(json.loads, files["log.jsonl"].splitlines()) if x.get("request_id") == mark["close"]]
        require(len(records) == 1 and session["status"] == "paused" and records[0]["command"] == "session close"
                and session["restored_instance"] == session["instance_id"] == records[0]["instance_id"]
                and session["id"] == records[0]["session_id"], "unverified administration close")
        result = records[0]["response"]
        require(result["active"] is False and result["record_seq"] == len(rows) and result["files"]["verified"] is True
                and result["quit"]["exited"] is True and not result["files"].get("warning") and not result["files"].get("note")
                and all(result[k] is True for k in ("ok","saved","exited","restored","unlocked","pause_verified"))
                and not any(result.get(k) for k in ("warning","warnings","record_error","save_error","checkpoint_error"))
                and all(result[k] == session[k] for k in ("id","instance_id","game_pid","turn","latest_save")),
                "unverified administration receipt")


def _verify_exit(files, session, marker):
    """Only attest restoration. An interrupted tail may still contain an
    unknown action, which can never become a continuation checkpoint."""
    rows = archive.record_check.ordered_rows(files, session["id"], mode=session["record_mode"])
    pending = len(archive.record_check.unresolved(rows))
    key = marker["request_id"]
    require(isinstance(key, str) and key and session["status"] == "interrupted"
            and session["progress_gap"] is True and session["restored_instance"] == session["instance_id"]
            and session["turn"] == session["saved_turn"] and marker == dict(
                request_id=key, seq=len(rows), hash=rows[-1]["hash"] if rows else "", pending=pending,
                saved_seq=session["saved_seq"], saved_hash=session["saved_hash"]), "unverified exit")
    match = [e for e in map(json.loads, files["log.jsonl"].splitlines()) if e.get("request_id") == key]
    require(len(match) == 1 and match[0]["command"] == "session recover-exited"
            and match[0]["session_id"] == session["id"] and match[0]["instance_id"] == session["instance_id"],
            "unknown recovery request")
    result = match[0]["response"]
    saved = result["files"]
    require(all(result[k] is True for k in ("ok", "exited", "restored", "unlocked", "progress_gap"))
            and result["active"] is False and result["saved"] is False and not result.get("already_recovered")
            and not any(result.get(k) for k in ("warning", "warnings", "save_error"))
            and result["record_seq"] == len(rows) and result.get("pending_records", 0) == pending
            and result.get("record_error") == ("result_unverified" if pending else None)
            and all(result[k] == session[k] for k in
                    ("id", "instance_id", "game_pid", "turn", "latest_save", "status", "interruption"))
            and saved["verified"] is True and saved["checked"] == saved["total"] > 0
            and not saved.get("warning") and not saved.get("note"), "unconfirmed exit")
    return key


class InterfaceProofError(ValueError):
    """The transfer succeeded, but the interface history did not verify."""


def _check_interface(verify, *args):
    try:
        verify(*args)
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise InterfaceProofError("unverified interface") from exc


def outcome_proof(files, session):
    # Avoid replaying an entire long game twice on every ordinary record.
    # This is only a cheap prefilter. Never parse a notice outside the chain.
    turn = session.get("turn")
    if type(turn) is not int:
        return None
    tail = files.get(f"executions/T{turn:04d}.jsonl", b"").rstrip().rsplit(b"\n", 1)[-1]
    if not tail or not terminal.notice(json.loads(tail).get("dialog"), session.get("identity")):
        return None
    rows = archive.record_check.ordered_rows(files, session["id"], mode=session["record_mode"])
    return terminal.evidence(session, rows, files, archive.snapshot)


def checked_end(files, session):
    """Only a closed, restored copy with the exact reserved notice may retire a fenced run."""
    mark = session.get("terminal_close")
    if not mark:
        return None
    fact = outcome_proof(files, session)
    require(session["status"] == "ended" and not session.get("progress_gap") and fact
            and session.get("restored_instance") == session.get("instance_id")
            and session.get("outcome") == (session.get("end") or {}).get("outcome") == fact["outcome"]
            and fact["effect"] == "applied" and fact["unresolved"] == 0, "terminal mismatch")
    row = json.loads(files[f"executions/T{fact['turn']:04d}.jsonl"].rstrip().rsplit(b"\n", 1)[-1])
    require(row.get("action_applied") is True and mark == dict(sequence=fact["sequence"], hash=fact["hash"],
            notice=row["dialog_id"], request_id=fact["request_id"]), "unmatched terminal exit")
    return fact


def sync(url, token, payload, root, host, *, cache=None):
    gid, title = payload["id"], payload["title"]
    turn, seq = payload.get("turn", 1), payload.get("sequence", 0)
    require(title and type(turn) is int and type(seq) is int and seq >= 0, "invalid checkpoint")
    mode = _mode(payload)
    require(not {"marker", "planTurn", "decisions"}.intersection(payload), "unexpected sync fields")

    def validate(s, files, rows):
        _format(s, mode)
        head = json.loads(files[archive.record_check.EXECUTION_HEAD])
        require(head["seq"] >= seq, "behind executions")
        if "pending_save" in payload:
            require(payload.get("phase") == "record" and s["turn"] == turn and
                    not {"exit", "refusal", "protection", "window_step", "turn_step"}.intersection(payload),
                    "invalid pending save phase")
            _check_interface(_verify_pending_save, rows,
                             payload["pending_save"], seq, mode, s, files, payload.get("modal_step"))
        if "turn_step" in payload:
            require(payload.get("phase") == "record" and head["seq"] == seq and s["turn"] == turn
                    and not {"exit", "refusal", "protection", "modal_step", "window_step"}.intersection(payload),
                    "invalid turn phase")
            _check_interface(_verify_turn, rows,
                             payload["turn_step"], seq, mode, s)
        if payload.get("phase") == "evidence":
            # A failed UI proof can still have a valid immutable public prefix.
            # Bind it to the revoked session. Never label this as verified
            # progress, protection, or a checkpoint.
            require(not {"exit", "refusal", "protection", "modal_step", "window_step"}.intersection(payload)
                    and seq > 0 and s["id"] == gid and s["created"] == payload["created"]
                    and s["game_pid"] == payload["game_pid"] and s["instance_id"] == payload["instance_id"]
                    and s["turn"] == turn and s["status"] == "active", "unbound raw evidence")
            return
        if "exit" in payload:
            require(payload.get("phase") == "reconcile" and s["turn"] == turn and head["seq"] == seq
                    and not {"refusal", "protection", "modal_step", "window_step"}.intersection(payload),
                    "invalid exit phase")
            _verify_exit(files, s, payload["exit"])
            return
        if "protection" in payload:
            require(payload["phase"] in ("protect", "close_game", "final") and s["turn"] == turn,
                    "invalid protection phase")
            _verify_protection(rows, payload["protection"], s, files)
        if "refusal" in payload:
            require(payload.get("phase") == "record" and s["status"] == "active" and s["turn"] == turn
                    and s["instance_id"] == payload["refusal"]["instance_id"], "invalid refusal phase")
            _check_interface(_verify_refusal, rows, payload["refusal"], seq, mode,
                             payload.get("modal_step", {}).get("request"))
            if payload["refusal"].get("command") == "labor":
                _labor_process(s, files, payload["refusal"], seq, rows[-1])
        if "modal_step" in payload:
            require("window_step" not in payload and payload.get("phase") in ("record", "checkpoint")
                    and s["turn"] == turn, "invalid modal phase")
            _check_interface(_verify_modal, rows,
                             payload["modal_step"], seq, mode, s, "pending_save" in payload)
        if "window_step" in payload:
            step = payload["window_step"]
            require("refusal" not in payload and payload.get("phase") == ("checkpoint" if step["final"] else "record")
                    and s["turn"] == turn, "invalid window phase")
            _check_interface(_verify_window_step, rows, step, seq, mode, s)
        # A result with an unknown effect cannot authorize handoff.
        if payload.get("phase") not in ("start_game", "record", "checkpoint"):
            require(not archive.record_check.unresolved(rows), "outcome pending")
            require(all(r["turn"] <= s["turn"] for r in rows), "future execution")
            if s["status"] == "ended":
                checked_end(files, s)
        if payload.get("phase") == "handoff":
            require(s["turn"] == turn and s["status"] == "active", "handoff not recorded")

    hot = cache is not None and mode == "managed" and payload.get("phase") in ("record", "checkpoint")

    # Only archive.sync may retry the same transport read. Repeating
    # publication or final readback could conceal an invalid version.
    meta = archive.sync(root, gid, url, token, host=host, title=title,
                        minimum=max(1, turn), validate_rows=validate, cache=cache, incremental=hot)
    pointer = root / "games" / gid
    location = pointer.resolve(strict=True)
    # Compare the published files byte-for-byte with the just-verified set.
    # Every checkpoint is independently re-read, even after a delta.
    known = cache._last if hot and payload["phase"] == "record" else None
    with archive.measure("readback"):
        local, files = archive.read_version(root, gid, _verified=known)
        require(local == meta and pointer.resolve(strict=True) == location, "archive moved during sync")
    with archive.measure("receipt"):
        session = json.loads(files["session.json"])
        _format(session, mode)
        receipt = dict(id=gid, turn=meta["turn"], status=meta["status"], files=len(files),
                       version=location.parent.name, retained=len(meta["retained"]), executions=meta["executions"],
                       created=meta["created"], instance_id=session.get("instance_id"), record_mode=mode,
                       latest_save=session["latest_save"], pause=session.get("pause"), outcome=session.get("outcome"))
        if payload.get("phase") in ("record", "evidence") or "exit" in payload:
            proof = outcome_proof(files, session)
            if proof:
                receipt["game_result"] = proof
        if payload.get("phase") == "evidence":
            receipt.update(raw_only=True, game_pid=session["game_pid"])
        if session["status"] == "ended" and session.get("terminal_close"):
            receipt.update(game_result=checked_end(files, session))
        if "turn_step" in payload:
            receipt["verified_turn"] = payload["turn_step"]["request_id"]
        if "refusal" in payload:
            receipt["verified_refusal"] = payload["refusal"]["request_id"]
        if "window_step" in payload:
            receipt["verified_window"] = payload["window_step"]["request_id"]
        if "modal_step" in payload:
            receipt["verified_modal"] = payload["modal_step"]["request_id"]
        if "pending_save" in payload:
            receipt["verified_pending_save"] = payload["pending_save"]["request_id"]
        if receipt["pause"]:
            snapshot = archive.pause_snapshot(files, receipt["pause"]["snapshot"])
            receipt["pause_state_sha256"] = _pause_digest(snapshot)
            if "protection" in payload:
                receipt["pause_continuity_sha256"] = _pause_digest({k: v for k, v in snapshot.items() if k != "notice"})
        if "protection" in payload:
            receipt["verified_protection"] = payload["protection"]["reply"]
        if "exit" in payload:
            receipt.update(verified_exit=payload["exit"]["request_id"], game_pid=session["game_pid"])
        if session["status"] == "paused" or "exit" in payload:
            receipt["save_sha256"] = hashlib.sha256(files["saves/" + session["latest_save"]]).hexdigest()
        return receipt


def _check_shutdown(rows, session, shutdown):
    """A fenced executor can only drain one city on the original turn."""
    seq = shutdown.get("sequence")
    require(type(seq) is int and 0 <= seq <= len(rows), "bad shutdown sequence")
    request = shutdown.get("request_id")
    tail = rows[seq:]
    if request is None:
        require(not tail, "unexpected shutdown write")
        return
    require(isinstance(request, str) and request and len(tail) == 2
            and [r["kind"] for r in tail] == ["intent", "result"]
            and all(r["request_id"] == request and r["command"] == "close-city"
                    and r["source"] == "mcp" and r["turn"] == session["turn"]
                    and r["instance_id"] == session["instance_id"] for r in tail), "wrong shutdown action")
    result = tail[-1]
    require(result.get("effect") == "applied" and result.get("ok") is True
            and result.get("action_applied") is True and result.get("dispatched") is True
            and result.get("turn_before") == result.get("turn_after") == session["turn"]
            and result.get("requires_response") is False, "unverified shutdown action")


def verify_local(root, payload, host):
    """Verify a resume point without touching credentials or the network."""
    gid = payload["id"]
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    pointer = root / "games" / gid
    location = pointer.resolve(strict=True)
    historical = payload.get("historical", False)
    require(type(historical) is bool, "invalid historical verification flag")
    if historical:
        meta, files = archive.read_historical_pause(root, gid, payload["version"])
    else:
        meta, files = archive.read_version(root, gid)
    require(meta and host and meta["host"] == host and location == pointer.resolve(strict=True),
            "unexpected archive source or version")
    session = json.loads(files["session.json"])
    head = meta["executions"]
    ended = meta["status"] == "ended" and session.get("outcome") in ("victory", "defeat")
    mode = _mode(payload)
    _format(session, mode)
    observed = dict(id=gid, title=meta["title"], created=meta["created"],
                    instance_id=session["instance_id"], turn=meta["turn"],
                    sequence=head["seq"], hash=head["hash"], latest_save=session["latest_save"],
                    version=payload["version"] if historical else location.parent.name)
    require(all(type(payload[k]) is type(v) and payload[k] == v for k, v in observed.items()),
            "resume point mismatch")
    result = dict(ok=True, status=meta["status"], **observed)
    if payload.get("terminal_only") is True:
        require(not historical and meta["status"] == "active" and session["game_pid"] == payload["game_pid"]
                and not {"exit", "protection", "shutdown"}.intersection(payload), "not a frozen game")
        fact = outcome_proof(files, session)
        require(fact and fact["sequence"] == head["seq"] and fact["hash"] == head["hash"],
                "missing player outcome")
        return dict(result, game_result=fact, raw_only=True)
    if "exit" in payload:
        require(not historical and "shutdown" not in payload and "protection" not in payload
                and session["game_pid"] == payload["game_pid"] and head["format"] == "v2"
                and meta["status"] == "interrupted", "not an interrupted archive")
        result.update(verified_exit=_verify_exit(files, session, payload["exit"]), progress_gap=True)
        fact = outcome_proof(files, session)
        if fact:
            result["game_result"] = fact
        return result
    require(head["format"] == "v2" and session.get("lifecycle") == 1 and not session.get("progress_gap")
            and (meta["status"] in ("active", "paused") or ended), "not verifiable")
    rows = archive.record_check.ordered_rows(files, gid, mode=mode)
    require(not archive.record_check.unresolved(rows)
            and all(row["turn"] <= meta["turn"] for row in rows), "pending or future action")
    if ended:
        end = session.get("end") or {}
        require(end.get("outcome") == session["outcome"] and session.get("restored_instance") == session["instance_id"],
                "terminal outcome not restored")
        result["outcome"] = session["outcome"]
        if session.get("terminal_close"):
            result["game_result"] = checked_end(files, session)
    if meta["status"] == "paused":
        # read_version already validates the snapshot and save contents, including
        # historical saves, their receipts and the v2 chain. Bind those checks to
        # the exact view observed by the caller before the process exited.
        point = session["pause"]
        board = archive.pause_snapshot(files, point["snapshot"])
        digest = _pause_digest(board)
        require(point["instance_id"] == observed["instance_id"] and point["turn"] == observed["turn"]
                and point["save"] == observed["latest_save"] and point["seq"] == observed["sequence"]
                and point["hash"] == observed["hash"] and head["pending"] == 0
                and payload.get("state_sha256") == digest, "pause point mismatch")
        stable = {k: v for k, v in board.items() if k != "notice"}
        result.update(pause=point, pause_state_sha256=digest, pause_continuity_sha256=_pause_digest(stable),
                      save_sha256=hashlib.sha256(files["saves/" + point["save"]]).hexdigest())
    if "protection" in payload:
        _verify_protection(rows, payload["protection"], session, files)
        result["verified_protection"] = payload["protection"]["reply"]
    if "shutdown" in payload:
        require(meta["status"] == "paused", "shutdown is not paused")
        _check_shutdown(rows, session, payload["shutdown"])
    return result


def _credential(path):
    require(path.is_file() and not path.is_symlink(), "invalid credential path")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), encoding="utf-8") as f:
        require(stat.S_ISREG(os.fstat(f.fileno()).st_mode), "invalid credential file")
        token = f.read().strip()
    require(token and not any(c.isspace() for c in token), "invalid credential")
    return token


def _sync_request(args, request, cache):
    """Private pipe envelope. The legacy command still takes a bare payload."""
    payload = request["payload"] if args.timed_sync else request
    if cache is not None:
        require(payload["record_mode"] == "managed", "unexpected stream mode")

    def read():
        return sync(args.url, _credential(args.credential), payload, args.root, args.host_id, cache=cache)

    if not args.timed_sync:
        return read()

    # Node and Python do not promise a common monotonic epoch. Charge startup
    # and pipe latency once, then use only the monotonic deadline. The parent
    # independently enforces the original budget even if wall time moves.
    sent, budget = request["sentAt"], request["budgetMs"]
    require(type(sent) is int and type(budget) is int and 0 < budget <= 125000, "invalid sync budget")
    remaining = budget - max(0, time.time_ns() // 1_000_000 - sent)
    remaining -= min(500, budget / 20)  # drain a final receipt or timeout before the hard kill

    def report(stage, elapsed_ms):
        # An array is a timing frame, never a receipt. No messages or request
        # fields are forwarded. Flush starts too, in case the read hangs.
        print(json.dumps([stage, round(elapsed_ms, 3)]), flush=True)

    try:
        if remaining <= 0:
            raise archive.ArchiveTimeout("startup")
        with archive.sync_scope(remaining / 1000, report):
            return read()
    except Exception as exc:
        stage = exc.stage if isinstance(exc, archive.ArchiveTimeout) else None
        print(json.dumps(["failed", type(exc).__name__, stage]), flush=True)
        raise


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("op", choices=("control", "sync", "sync-stream", "preflight", "verify-local"))
    parser.add_argument("--url", required=True)
    parser.add_argument("--credential", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--host-id")
    parser.add_argument("--timed-sync", action="store_true")
    args = parser.parse_args()
    require(not args.timed_sync or args.op in ("sync", "sync-stream"), "invalid operation")
    parts = urlsplit(args.url)
    require(parts.scheme in ("http", "https") and parts.hostname and parts.username is None
            and not parts.query and not parts.fragment, "invalid endpoint")
    if args.op == "sync-stream":
        # Parent-owned pipe only. No listener, credential cache, or write RPCs.
        cache = archive.SyncCache()
        run = None
        for line in sys.stdin.buffer:
            require(line.endswith(b"\n"), "incomplete request")
            request = json.loads(line)
            payload = request["payload"] if args.timed_sync else request
            if run != payload.get("runId"):
                run = payload.get("runId")
                cache = archive.SyncCache()
            result = _sync_request(args, request, cache)
            print(json.dumps(result, ensure_ascii=True), flush=True)
        return
    payload = json.load(sys.stdin)
    if args.op == "verify-local":
        result = verify_local(args.root, payload, args.host_id)
    elif args.op == "sync":
        result = _sync_request(args, payload, None)
    else:
        token = _credential(args.credential)
        if args.op == "preflight":
            result = preflight(args.url, token, payload)
        else:
            result = control(args.url, token, payload)
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # CLI diagnostics never include RPC arguments, private archive data or headers.
        sys.exit("lifecycle failed: " + type(exc).__name__)
