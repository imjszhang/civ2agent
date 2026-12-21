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
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

import civ2archive as archive
from civ2archive import require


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
        end-turn found-city move goto close-city respond activate order produce rates revolt
    """.split())
    _mode(payload)
    require(payload.keys() == {"record_mode"}, "unexpected preflight fields")
    with _admin(url, token) as rpc:
        catalog = rpc("tools/list", {})
        names = {tool["name"] for tool in catalog["tools"]}
        require(required <= names, "missing lifecycle tools")
        info = _call(rpc, "server_info")
        require(info["ok"] and info["protocol"] == 6 and "turn_records" not in info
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
        return dict(role="admin", protocol=6, execution_records=2, lifecycle_receipts=1, game_reports=2, lease_timing=1, tools=len(names),
                    busy=busy, held=held, active=not idle)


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


def _verify_refusal(rows, proof, seq, mode):
    """Verify the new pair against the last synchronized prefix, including
    the registered digest when opaque player references were used."""
    require(len(rows) == seq and seq >= 2 and not archive.record_check.unresolved(rows),
            "unexpected execution prefix")
    intent, result = rows[-2:]
    require(intent["kind"] == "intent" and result["kind"] == "result"
            and intent["source"] == result["source"] == "mcp" and intent["prev"] == proof["prev"]
            and intent["request_id"] == proof["request_id"] and intent["command"] == proof["command"]
            and intent["turn"] == proof["turn"] and intent["instance_id"] == proof["instance_id"]
            and result["expired_dialog_id"] == proof["expired_dialog_id"]
            and result["dialog_id"] == proof["dialog_id"]
            and (mode != "managed" or intent["action_digest"] == proof["action_digest"]),
            "window refusal mismatch")


def _verify_window_step(rows, proof, seq, mode, session):
    """Reconcile an outstanding effect against the exact local v2 suffix.
    The final save only closes the interaction, never the original effect."""
    final, turn, pid = proof["final"], proof["turn"], proof["game_pid"]
    root, key = proof["original"], proof["request_id"]
    n = 3 if final else 2
    require(type(final) is bool and type(pid) is int and type(turn) is int and len(rows) == seq and seq >= n + 1
            and session["status"] == "active" and session["instance_id"] == proof["instance_id"]
            and session["game_pid"] == pid and session["turn"] == session["saved_turn"] == turn - int(not final),
            "invalid window position")
    intent, result = rows[-n:][:2]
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
    first = root == key
    pending = archive.record_check.unresolved(rows[:-n])
    if first:
        require(not final and not pending and result["command"] in ("close-city", "rates")
                and result["ok"] is False and result["raw_ok"] is False and result["effect"] == "unknown"
                and result["error"] == result["raw_error"] == "modal_open" and result["action_applied"] is None
                and result["window_resolved"] is (result["command"] == "rates") and result["dialog"],
                "missing unknown window effect")
    else:
        require(len(pending) == 1 and pending[0]["request_id"] == root and pending[0]["kind"] == "result"
                and pending[0]["effect"] == "unknown" and pending[0]["command"] in ("close-city", "rates")
                and pending[0]["instance_id"] == session["instance_id"] and pending[0]["turn"] == turn
                and result["command"] in ("respond", "close-city")
                and result["ok"] is True and result["action_applied"] is True
                and result["effect"] in ("applied", "partial") and rows[-n-1]["kind"] == "result"
                and rows[-n-1]["dialog_id"] == proof["target"], "disconnected window reply")
    if final:
        end = rows[-1]
        require(end["kind"] == "resolution" and end["request_id"] == root and end["source"] == "mcp"
                and end["instance_id"] == session["instance_id"] and end["turn"] == end["observed_turn"] == turn
                and end["effect"] == "unknown" and end["evidence_request_id"] == key
                and all(result[k] is None for k in ("dialog", "dialog_id", "city_window", "tax_window"))
                and session["saved_seq"] == seq and session["saved_hash"] == end["hash"]
                and session["latest_save"] == f"T{turn:04}.SAV" and not archive.record_check.unresolved(rows),
                "unverified window resolution")
    else:
        old, new = proof["target"], result["dialog_id"]
        require(all(isinstance(x, str) and re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", x) for x in (old, new))
                and int(old.split("-")[1]) < int(new.split("-")[1]) <= 2**53 - 1
                and (result.get("dialog") or (result.get("city_window") or {}).get("modal") is True)
                and [r["request_id"] for r in archive.record_check.unresolved(rows)] == [root],
                "window did not progress")


def sync(url, token, payload, root, host):
    gid, title = payload["id"], payload["title"]
    turn, seq = payload.get("turn", 1), payload.get("sequence", 0)
    require(title and type(turn) is int and type(seq) is int and seq >= 0, "invalid checkpoint")
    mode = _mode(payload)
    require(not {"marker", "planTurn", "decisions"}.intersection(payload), "unexpected sync fields")

    def validate(s, files):
        _format(s, mode)
        head = json.loads(files[archive.record_check.EXECUTION_HEAD])
        require(head["seq"] >= seq, "behind executions")
        if "refusal" in payload:
            require(payload.get("phase") == "record" and s["status"] == "active" and s["turn"] == turn
                    and s["instance_id"] == payload["refusal"]["instance_id"], "invalid refusal phase")
            _verify_refusal(archive.record_check.ordered_rows(files, gid, mode=mode), payload["refusal"], seq, mode)
        if "window_step" in payload:
            step = payload["window_step"]
            require("refusal" not in payload and payload.get("phase") == ("checkpoint" if step["final"] else "record")
                    and s["turn"] == turn, "invalid window phase")
            _verify_window_step(archive.record_check.ordered_rows(files, gid, mode=mode), step, seq, mode, s)
        # A result with an unknown effect cannot authorize handoff.
        if payload.get("phase") not in ("start_game", "record", "checkpoint"):
            rows = archive.record_check.ordered_rows(files, gid, mode=mode)
            require(not archive.record_check.unresolved(rows), "outcome pending")
            require(all(r["turn"] <= s["turn"] for r in rows), "future execution")
        if payload.get("phase") == "handoff":
            require(s["turn"] == turn and s["status"] == "active", "handoff not recorded")

    def once():
        meta = archive.sync(root, gid, url, token, host=host, title=title,
                            minimum=max(1, turn), validate=validate)
        pointer = root / "games" / gid
        location = pointer.resolve(strict=True)
        local, files = archive.read_version(root, gid)
        require(local == meta and pointer.resolve(strict=True) == location, "archive moved during sync")
        session = json.loads(files["session.json"])
        _format(session, mode)
        receipt = dict(id=gid, turn=meta["turn"], status=meta["status"], files=len(files),
                       version=location.parent.name, retained=len(meta["retained"]), executions=meta["executions"],
                       created=meta["created"], instance_id=session.get("instance_id"), record_mode=mode,
                       latest_save=session["latest_save"], pause=session.get("pause"), outcome=session.get("outcome"))
        if "refusal" in payload:
            receipt["verified_refusal"] = payload["refusal"]["request_id"]
        if "window_step" in payload:
            receipt["verified_window"] = payload["window_step"]["request_id"]
        if receipt["pause"]:
            receipt["pause_state_sha256"] = _pause_digest(archive.pause_snapshot(files, receipt["pause"]["snapshot"]))
        if session["status"] == "paused":
            receipt["save_sha256"] = hashlib.sha256(files["saves/" + session["latest_save"]]).hexdigest()
        return receipt
    return archive.retry(once)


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
    require(head["format"] == "v2" and session.get("lifecycle") == 1 and not session.get("progress_gap")
            and (meta["status"] in ("active", "paused") or ended), "not verifiable")
    rows = archive.record_check.ordered_rows(files, gid, mode=mode)
    require(not archive.record_check.unresolved(rows)
            and all(row["turn"] <= meta["turn"] for row in rows), "pending or future action")
    observed = dict(id=gid, title=meta["title"], created=meta["created"],
                    instance_id=session["instance_id"], turn=meta["turn"],
                    sequence=head["seq"], hash=head["hash"], latest_save=session["latest_save"],
                    version=payload["version"] if historical else location.parent.name)
    require(all(type(payload[k]) is type(v) and payload[k] == v for k, v in observed.items()),
            "resume point mismatch")
    result = dict(ok=True, status=meta["status"], **observed)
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


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("op", choices=("control", "sync", "preflight", "verify-local"))
    parser.add_argument("--url", required=True)
    parser.add_argument("--credential", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--host-id")
    args = parser.parse_args()
    parts = urlsplit(args.url)
    require(parts.scheme in ("http", "https") and parts.hostname and parts.username is None
            and not parts.query and not parts.fragment, "invalid endpoint")
    payload = json.load(sys.stdin)
    if args.op == "verify-local":
        result = verify_local(args.root, payload, args.host_id)
    else:
        token = _credential(args.credential)
        if args.op == "sync":
            result = sync(args.url, token, payload, args.root, args.host_id)
        elif args.op == "preflight":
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
