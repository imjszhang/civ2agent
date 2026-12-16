"""POSIX client archive. Network access is confined to fetch(), never used for verify."""

import argparse
import gzip
from http.client import HTTPException
import hashlib
import io
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import time
import unicodedata
import zipfile
from pathlib import Path
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from urllib.parse import urlsplit
from collections import Counter

from civ2lib import record_check
from civ2lib.board import complete_snapshot

LIMIT = 128 * 1024**2


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fetch(gid, url, token, expected=None):
    base = urlsplit(url)
    require(
        base.scheme in ("http", "https")
        and base.hostname
        and base.username is None
        and not base.query
        and not base.fragment,
        "invalid URL",
    )
    headers = {}
    if token:
        headers["Authorization"] = "Bearer " + token
    if expected:
        require(re.fullmatch("[0-9a-f]{64}", expected), "invalid digest")
        headers["If-Match"] = '"' + expected + '"'
    req = Request(url.rstrip("/") + "/pack/" + gid, headers=headers)
    with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=30) as response:
        require(
            response.status == 200 and response.headers.get_content_type() == "application/zip",
            "invalid response",
        )
        raw = response.read(LIMIT + 1)
        digest = hashlib.sha256(raw).hexdigest()
        require(
            response.headers.get("ETag") == '"' + digest + '"'
            and (not expected or expected == digest),
            "export checksum mismatch",
        )
        return unpack(raw), digest


def unpack(raw):
    require(len(raw) <= LIMIT, "archive too large")
    files, seen = {}, set()
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        require(
            len(z.infolist()) <= 8001 and sum(i.file_size for i in z.infolist()) <= LIMIT,
            "archive limits",
        )
        for i in z.infolist():
            n = i.filename
            key = unicodedata.normalize("NFC", n).casefold()
            require(
                i.orig_filename == n
                and key not in seen
                and not re.search(r"[\\:\x00-\x1f]", n)
                and all(p and not p.endswith((".", " ")) for p in n.split("/"))
                and key.split("/")[0]
                in (
                    "session.json",
                    "spec.json",
                    "log.jsonl",
                    "turns.jsonl",
                    "brief.md",
                    "saves",
                    "snapshots",
                    "agent",
                    "runs",
                )
                and stat.S_IFMT(i.external_attr >> 16) in (0, stat.S_IFREG),
                "unsafe entry",
            )
            seen.add(key)
            files[n] = z.read(i)
    return files


def manifest(files):
    return {n: [len(b), hashlib.sha256(b).hexdigest()] for n, b in files.items()}


def read_version(root, gid):
    root = Path(root).resolve()
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    link = root / "games" / gid
    if not link.is_symlink():
        require(not link.exists(), "unmanaged destination")
        return None, {}
    target = link.resolve(strict=True)
    require(
        target.parent.parent == root / "games" / ".versions" / gid and target.name == "data",
        "unexpected destination",
    )
    meta = json.loads((target.parent / "manifest.json").read_text())
    require(meta["id"] == gid, "wrong manifest")
    files = {}
    for p in target.rglob("*"):
        require(not p.is_symlink(), "local symlink")
        if p.is_file():
            files[p.relative_to(target).as_posix()] = p.read_bytes()
    require(manifest(files) == meta["files"], "checksum mismatch")
    session, decisions = _inspect(files, gid, meta["title"])
    require(
        all(session[k] == meta[k] for k in ("turn", "status", "created", "updated")),
        "wrong manifest",
    )
    # Older manifests stay immutable on disk. Expose their missing history explicitly.
    require(meta.setdefault("decisions", decisions) == decisions, "wrong decision manifest")
    return meta, files


def snapshot(files, turn):
    name = f"snapshots/T{turn:04}.json"
    require((name in files) != (name + ".gz" in files), "missing or duplicate snapshot")
    if name in files:
        data = files[name]
    else:
        with gzip.GzipFile(fileobj=io.BytesIO(files[name + ".gz"])) as stream:
            data = stream.read(16 * 1024**2 + 1)
            require(len(data) <= 16 * 1024**2, "snapshot too large")
    board = json.loads(data, object_pairs_hook=record_check.archive_object)
    require(isinstance(board, dict) and type(board.get("turn")) is int and board["turn"] == turn,
            "wrong snapshot")
    return board


def inspect(files, gid, title):
    return _inspect(files, gid, title)[0]


def _inspect(files, gid, title):
    session = json.loads(files["session.json"], object_pairs_hook=record_check.archive_object)
    require(
        session["id"] == gid
        and (title is None or session["title"] == title)
        and session["created"]
        and not session.get("review_only"),
        "wrong game",
    )
    turn = session["turn"]
    require(type(turn) is int and 1 <= turn <= 9999, "invalid turn")
    recorded = "turn_records" in session
    if recorded:
        require(type(session["turn_records"]) is int and session["turn_records"] == 1,
                "unknown decision format")
        # The legacy diagnostic log may contain a public lease view. Managed
        # writers strip it recursively, including from command diagnostics.
        for line in files.get("log.jsonl", b"").splitlines():
            try:
                json.loads(line, object_pairs_hook=record_check.archive_object)
            except (json.JSONDecodeError, UnicodeDecodeError):
                # Diagnostics are best-effort. Replay reports truncated lines.
                continue
    latest = session["latest_save"]
    require(latest == f"T{turn:04}.SAV" or re.fullmatch(rf"P{turn:04}(?:-[0-9a-f]{{8}})?\.SAV", latest),
            "inconsistent save")
    if latest.startswith("P") or "save_receipts" in session:
        data = files.get("saves/" + latest)
        receipt = session.get("save_receipts", {}).get(latest)
        require(data and receipt == {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()},
                "unverified latest save")
    hook = record_check.archive_object if recorded else None
    turns = [json.loads(line, object_pairs_hook=hook)["turn"] for line in files["turns.jsonl"].splitlines()]
    require(
        turns
        and all(type(t) is int for t in turns)
        and (not recorded or turns[0] == 1)
        and 1 <= turns[0] <= turn
        and turns == list(range(turns[0], turn + 1)),
        "missing turn",
    )
    for t in turns:
        tag = f"T{t:04}"
        data = files.get(f"saves/{tag}.SAV")
        require(data, "missing save")
        receipt = session.get("save_receipts", {}).get(tag + ".SAV")
        if recorded or receipt is not None:
            require(receipt == {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()},
                    "turn save changed")
        board = snapshot(files, t)
        if recorded:
            require(complete_snapshot(board), "incomplete player snapshot")
    decisions = record_check.validate(files, gid)
    require(recorded or not decisions["seq"], "unversioned decisions")
    decisions["format"] = "v1" if recorded else "legacy"
    return session, decisions


def sync(
    root, gid, url, token="", *, host=None, title=None, minimum=1, validate=None, expected=None
):
    import fcntl

    root = Path(root).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    versions = root / "games" / ".versions" / gid
    for directory in (root / "games", versions.parent, versions):
        directory.mkdir(mode=0o700, exist_ok=True)
        require(not directory.is_symlink(), "unexpected link")
    with os.fdopen(
        os.open(versions / "lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "w"
    ) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        prev, old = read_version(root, gid)
        files, digest = fetch(gid, url, token, expected)
        source = set(files)
        if prev:
            previous = old["turns.jsonl"].splitlines()
            require(
                files["turns.jsonl"].splitlines()[: len(previous)] == previous,
                "historical turn conflict",
            )
            require(prev["host"] == (host or url.rstrip("/")), "identity conflict")
        for n, b in old.items():
            if re.fullmatch(r"saves/[TP][0-9]+(?:-[0-9a-f]{8})?\.SAV", n):
                require(files.setdefault(n, b) == b, "historical save conflict")
            elif n.startswith("snapshots/"):
                require(files.setdefault(n, b) == b, "historical snapshot conflict")
            elif n.startswith(record_check.PREFIX) and n.endswith(".jsonl"):
                # A consistent new chain alone cannot rule out replacement of a
                # previously verified line. Keep the prior bytes as the trust anchor.
                require(files.get(n, b"").startswith(b), "historical decision conflict")
        s, decisions = _inspect(files, gid, title)
        if prev and prev["decisions"]["format"] == "v1":
            require(decisions["format"] == "v1", "decision format downgrade")
        require(s["turn"] >= minimum, "behind checkpoint")
        if validate:
            validate(s, files)
        meta = dict(
            id=gid,
            title=s["title"],
            created=s["created"],
            host=host or url.rstrip("/"),
            sha256=digest,
            turn=s["turn"],
            status=s["status"],
            updated=s["updated"],
            retained=sorted(set(files) - source),
            files=manifest(files),
            decisions=decisions,
        )
        if prev:
            require(
                all(meta[k] == prev[k] for k in ("created", "host", "title", "id"))
                and meta["turn"] >= prev["turn"]
                and meta["updated"] >= prev["updated"],
                "identity conflict or older source",
            )
        if meta != prev:
            stage = Path(tempfile.mkdtemp(dir=versions))
            tmp = stage / "pending"
            try:
                for n, b in files.items():
                    p = stage / "data" / n
                    p.parent.mkdir(parents=True, exist_ok=True)
                    with p.open("xb") as f:
                        f.write(b)
                    require(p.read_bytes() == b, "local write failed")
                (stage / "manifest.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))
                tmp.symlink_to(stage.relative_to(root / "games") / "data")
                os.replace(tmp, root / "games" / gid)
            except Exception:
                shutil.rmtree(stage, ignore_errors=True)
                raise
        return meta


def review(root, gid, turn=None):
    """Summarize locally. Return private decision text and full state only for a requested turn."""
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    meta, files = read_version(root, gid)
    require(meta, "not archived")
    session = json.loads(files["session.json"])
    rows = [json.loads(line) for line in files["turns.jsonl"].splitlines()]
    if turn is not None:
        require(type(turn) is int and 1 <= turn <= 9999, "invalid replay turn")
        rows = [row for row in rows if row["turn"] == turn]
        # An early prompt can precede the first safe save for this turn.
        if not rows:
            require(f"agent/decisions/T{turn:04}.jsonl" in files, "turn not archived")
            rows = [{"turn": turn}]
    # The older diagnostic log is best-effort. A partial last line must not
    # conceal a separately verified decision chain or a stable player board.
    commands = Counter()
    invalid_commands = 0
    for line in files.get("log.jsonl", b"").splitlines():
        if not line.strip():
            continue
        try:
            command = json.loads(line)["command"]
            require(isinstance(command, str), "invalid command")
        except (KeyError, ValueError, TypeError):
            invalid_commands += 1
        else:
            commands[command] += 1
    report = dict(
        id=gid,
        status=session["status"],
        config=session.get("spec"),
        latest_save="saves/" + session["latest_save"],
        commands=commands,
        invalid_commands=invalid_commands,
        decisions=meta["decisions"],
        turns=[],
    )
    for row in rows:
        tag = f'T{row["turn"]:04}'
        entry = {
            k: row.get(k)
            for k in ("turn", "year", "gold", "research", "beakers", "cities", "units")
        }
        name = f"agent/strategy/{tag}.md"
        entry["strategy"] = name if files.get(name) else None
        name = f"agent/decisions/{tag}.jsonl"
        lines = files.get(name, b"")
        entry["decision_file"] = name if lines else None
        entry["decision_count"] = lines.count(b"\n")
        saved = f"saves/{tag}.SAV"
        entry["save"] = saved if saved in files and row["turn"] <= session["turn"] else None
        if turn is not None:
            entry["snapshot"] = snapshot(files, turn) if entry["save"] else None
            entry["decisions"] = [json.loads(line) for line in lines.splitlines()]
        report["turns"].append(entry)
    return report


def verify(root, gid):
    meta, _ = read_version(root, gid)
    require(meta, "no local archive")
    return meta


def retry(action):
    for attempt in range(3):
        try:
            return action()
        except (OSError, ValueError, zipfile.BadZipFile, EOFError, KeyError, HTTPException):
            if attempt == 2:
                raise
            time.sleep(1 + attempt)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["sync", "verify", "replay"])
    parser.add_argument("id")
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--url")
    parser.add_argument("--token-file", type=Path)
    parser.add_argument("--sha256")
    parser.add_argument("--host-id")
    parser.add_argument("--turn", type=int, help="replay only: include this turn's private decisions and state")
    args = parser.parse_args()
    require(args.turn is None or args.action == "replay", "--turn requires replay")
    root = args.root.resolve()
    if args.action == "sync":
        require(args.url, "--url required")
        token = args.token_file.read_text().strip() if args.token_file else ""
        result = retry(
            lambda: sync(root, args.id, args.url, token, host=args.host_id, expected=args.sha256)
        )
    elif args.action == "verify":
        result = verify(root, args.id)
    else:
        result = review(root, args.id, args.turn)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(
            "archive pending:",
            str(exc) if type(exc) == ValueError else type(exc).__name__,
            file=sys.stderr,
        )
        sys.exit(1)
