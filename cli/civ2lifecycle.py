"""Trusted client for lifecycle control and verified local receipts. Never run in a player workspace."""

import argparse
from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

import civ2archive as archive
from civ2archive import require


def control(url, token, payload):
    """One RPC per invocation. In particular, never retry an uncertain write."""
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
        result = rpc("tools/call", dict(name="lifecycle_control", arguments=payload))
        reply = json.loads(result["content"][0]["text"])
        require(type(reply.get("ok")) is bool, "invalid lifecycle response")
        return reply
    finally:
        if "Mcp-Session-Id" in headers:
            with suppress(OSError):
                http.open(Request(endpoint, headers=headers, method="DELETE"), timeout=5).close()


def sync(url, token, payload, root, host):
    gid, title = payload["id"], payload["title"]
    turn, seq = payload.get("turn", 1), payload.get("sequence", 0)
    require(title and type(turn) is int and type(seq) is int and seq >= 0, "invalid checkpoint")
    marker, plan = payload.get("marker"), payload.get("planTurn")

    def validate(s, files):
        require(s.get("turn_records") == 1, "unrecorded game")
        head = json.loads(files.get("agent/decisions/head.json", b'{"seq":0}'))
        require(head["seq"] >= seq, "behind decisions")
        # An unknown effect can have a result row. The legacy pending count
        # only covers missing rows, so it alone cannot authorize a handoff.
        if payload.get("phase") not in ("start_game", "record", "checkpoint"):
            rows = archive.record_check.ordered_rows(files, gid)
            require(not archive.record_check.unresolved(rows), "outcome pending")
            require(all(r["turn"] <= s["turn"] for r in rows), "future decision")
        if payload.get("phase") == "handoff":
            require(s["turn"] == turn and s["status"] == "active" and marker
                    and marker.encode() in files.get("agent/notes.md", b""), "handoff not recorded")

    def once():
        meta = archive.sync(root, gid, url, token, host=host, title=title,
                            minimum=max(1, turn), validate=validate)
        pointer = root / "games" / gid
        location = pointer.resolve(strict=True)
        local, files = archive.read_version(root, gid)
        require(local == meta and pointer.resolve(strict=True) == location, "archive moved during sync")
        session = json.loads(files["session.json"])
        strategy = files.get(f"agent/strategy/T{plan:04}.md") if plan else None
        return dict(id=gid, turn=meta["turn"], status=meta["status"], files=len(files),
                    version=location.parent.name, retained=len(meta["retained"]), decisions=meta["decisions"],
                    created=meta["created"], instance_id=session.get("instance_id"),
                    latest_save=session["latest_save"], pause=session.get("pause"), outcome=session.get("outcome"),
                    notes_verified=bool(marker and marker.encode() in files.get("agent/notes.md", b"")),
                    strategy_sha256=hashlib.sha256(strategy.replace(b"\r\n", b"\n")).hexdigest() if strategy else None)
    return archive.retry(once)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("op", choices=("control", "sync"))
    parser.add_argument("--url", required=True)
    parser.add_argument("--credential", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--host-id")
    args = parser.parse_args()
    parts = urlsplit(args.url)
    require(parts.scheme in ("http", "https") and parts.hostname and parts.username is None
            and not parts.query and not parts.fragment, "invalid endpoint")
    token = args.credential.read_text().strip()
    require(token, "no credential")
    payload = json.load(sys.stdin)
    result = (control(args.url, token, payload) if args.op == "control" else
              sync(args.url, token, payload, args.root, args.host_id))
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # CLI diagnostics never include RPC arguments, private archive data or headers.
        sys.exit("lifecycle failed: " + type(exc).__name__)
