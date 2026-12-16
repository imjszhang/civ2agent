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
                                     clientInfo=dict(name="civ2-lifecycle", version="1")))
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
    with _admin(url, token) as rpc:
        return _call(rpc, "lifecycle_control", **payload)


def _mode(payload):
    mode = payload.get("record_mode")
    require(mode in (None, "generic", "managed"), "unsupported record mode")
    return mode


def _format(session, mode):
    v = 2 if mode else 1
    require(type(session.get("turn_records")) is int and session["turn_records"] == v
            and session.get("record_mode") == mode, "wrong record mode")
    return v


def preflight(url, token, payload):
    """Read-only capability check. Do not echo library text or host state."""
    required = set("""
        server_info lifecycle_control read_game list_games game_status claim release
        start_game resume_game recover_game close_game list_saves get_context write_notes
        write_strategy read_record state status dialog list_guides read_guide list_rules read_rule
        end-turn found-city move goto close-city respond activate order produce rates revolt
    """.split())
    mode = _mode(payload)
    if mode:
        require("guide" not in payload and "rule" not in payload, "unexpected host strategy")
        required.difference_update("get_context write_notes write_strategy read_record list_guides read_guide list_rules read_rule".split())
    with _admin(url, token) as rpc:
        catalog = rpc("tools/list", {})
        names = {tool["name"] for tool in catalog["tools"]}
        require(required <= names, "missing lifecycle tools")
        info = _call(rpc, "server_info")
        require(info["ok"] and info["protocol"] == 6 and type(info["turn_records"]) is int
                and info["turn_records"] == 1 and set(info["tools"]) == names, "unsupported gateway")
        if mode:
            require(type(info.get("execution_records")) is int and info["execution_records"] == 2,
                    "missing execution records")
        for kind in ("guide", "rule"):
            if kind in payload:
                name = payload[kind]
                require(isinstance(name, str) and name.strip(), "missing library name")
                doc = _call(rpc, "read_" + kind, name=name)
                require(doc["ok"] and isinstance(doc.get("text"), str) and doc["text"].strip(),
                        "unavailable library item")
        view = _call(rpc, "read_game")
        require(view["ok"] and type(view["busy"]) is bool, "incomplete gateway state")
        held = view["holder"] is not None or view["source"] is not None
        game = _call(rpc, "game_status")
        idle = not game["ok"] and game.get("error") == "illegal" and (
            game.get("reason") or "").startswith("没有进行中的游戏局")
        busy = view["busy"] or game.get("error") == "busy"
        require(idle or game["ok"] or busy, "unknown game state")
        return dict(role="admin", protocol=6, turn_records=1, tools=len(names),
                    busy=busy, held=held, active=not idle, **({"execution_records": 2} if mode else {}))


def _pause_digest(state):
    """Match stateDigest using private slot spaces instead of player references."""
    board = {k: v for k, v in state.items() if k not in ("lease", "desktop_paused", "background")}
    if "player_view" in board:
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


def sync(url, token, payload, root, host):
    gid, title = payload["id"], payload["title"]
    turn, seq = payload.get("turn", 1), payload.get("sequence", 0)
    require(title and type(turn) is int and type(seq) is int and seq >= 0, "invalid checkpoint")
    mode = _mode(payload)
    marker, plan = payload.get("marker"), payload.get("planTurn")

    def validate(s, files):
        _format(s, mode)
        path = "executions/head.json" if mode else "agent/decisions/head.json"
        head = json.loads(files.get(path, b'{"seq":0}'))
        require(head["seq"] >= seq, "behind decisions")
        # An unknown effect can have a result row. The legacy pending count
        # only covers missing rows, so it alone cannot authorize a handoff.
        if payload.get("phase") not in ("start_game", "record", "checkpoint"):
            rows = archive.record_check.ordered_rows(files, gid, v=2, mode=mode) if mode else archive.record_check.ordered_rows(files, gid)
            require(not archive.record_check.unresolved(rows), "outcome pending")
            require(all(r["turn"] <= s["turn"] for r in rows), "future decision")
        if payload.get("phase") == "handoff":
            require(s["turn"] == turn and s["status"] == "active" and (mode or (marker
                    and marker.encode() in files.get("agent/notes.md", b""))), "handoff not recorded")

    def once():
        meta = archive.sync(root, gid, url, token, host=host, title=title,
                            minimum=max(1, turn), validate=validate)
        pointer = root / "games" / gid
        location = pointer.resolve(strict=True)
        local, files = archive.read_version(root, gid)
        require(local == meta and pointer.resolve(strict=True) == location, "archive moved during sync")
        session = json.loads(files["session.json"])
        strategy = files.get(f"agent/strategy/T{plan:04}.md") if plan else None
        receipt = dict(id=gid, turn=meta["turn"], status=meta["status"], files=len(files),
                    version=location.parent.name, retained=len(meta["retained"]), decisions=meta["decisions"],
                    created=meta["created"], instance_id=session.get("instance_id"),
                    latest_save=session["latest_save"], pause=session.get("pause"), outcome=session.get("outcome"),
                    notes_verified=bool(marker and marker.encode() in files.get("agent/notes.md", b"")),
                    strategy_sha256=hashlib.sha256(strategy.replace(b"\r\n", b"\n")).hexdigest() if strategy else None)
        if mode:
            _format(session, mode)
            receipt["record_mode"] = mode
            receipt["executions"] = receipt["decisions"]
            del receipt["notes_verified"], receipt["strategy_sha256"]
        if receipt["pause"]:
            receipt["pause_state_sha256"] = _pause_digest(archive.pause_snapshot(files, receipt["pause"]["snapshot"]))
        return receipt
    return archive.retry(once)


def verify_local(root, payload, host):
    """Verify a resume point without touching credentials or the network."""
    gid = payload["id"]
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    pointer = root / "games" / gid
    location = pointer.resolve(strict=True)
    meta, files = archive.read_version(root, gid)
    require(meta and host and meta["host"] == host and location == pointer.resolve(strict=True),
            "unexpected archive source or version")
    session = json.loads(files["session.json"])
    head = meta["decisions"]
    ended = meta["status"] == "ended" and session.get("outcome") in ("victory", "defeat")
    mode = _mode(payload)
    v = _format(session, mode)
    require(head["format"] == f"v{v}" and session.get("lifecycle") == 1 and not session.get("progress_gap")
            and (meta["status"] in ("active", "paused") or ended), "not verifiable")
    rows = archive.record_check.ordered_rows(files, gid, v=2, mode=mode) if mode else archive.record_check.ordered_rows(files, gid)
    require(not archive.record_check.unresolved(rows)
            and all(row["turn"] <= meta["turn"] for row in rows), "pending or future action")
    observed = dict(id=gid, title=meta["title"], created=meta["created"],
                    instance_id=session["instance_id"], turn=meta["turn"],
                    sequence=head["seq"], hash=head["hash"], latest_save=session["latest_save"],
                    version=location.parent.name)
    require(all(type(payload[k]) is type(v) and payload[k] == v for k, v in observed.items()),
            "resume point mismatch")
    return dict(ok=True, status=meta["status"], **observed)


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
