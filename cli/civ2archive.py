"""POSIX client archive. Network access is confined to fetch(), never used for verify."""

import argparse
import copy
from dataclasses import dataclass
import gzip
from http.client import HTTPException, IncompleteRead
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
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from urllib.parse import urlsplit
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar

from civ2lib import record_check, archive_store
from civ2lib.board import complete_snapshot, player_snapshot, player_windows

LIMIT = 128 * 1024**2
_scope = ContextVar("archive_sync", default=(None, None))


class ArchiveTimeout(TimeoutError):
    def __init__(self, stage):
        self.stage = stage
        super().__init__("archive deadline exceeded")


@contextmanager
def sync_scope(seconds, report):
    """One deadline for the lock, HTTP attempts, publication and local proof."""
    token = _scope.set((None if seconds is None else time.monotonic() + seconds, report))
    try:
        yield
    finally:
        _scope.reset(token)


def _remaining(stage, maximum):
    deadline, _ = _scope.get()
    if deadline is None:
        return maximum
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ArchiveTimeout(stage)
    return min(remaining, maximum)


@contextmanager
def measure(stage):
    _, report = _scope.get()
    start = time.monotonic()
    if report:
        report(stage, -1)
    try:
        _remaining(stage, 1)
        yield
        _remaining(stage, 1)
    finally:
        if report:
            report(stage, (time.monotonic() - start) * 1000)


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fetch(gid, url, token, expected=None, *, capabilities=None, request=None):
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
    endpoint = url.rstrip("/") + "/pack/" + gid
    body = None
    if request is not None:
        require(not expected, "cannot apply a patch to a pinned ZIP download")
        endpoint += "/delta"
        headers["Content-Type"] = "application/json"
        body = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode()
    req = Request(endpoint, headers=headers, data=body)
    with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=_remaining("fetch", 30)) as response:
        require(
            response.status == 200 and response.headers.get_content_type() == "application/zip",
            "invalid response",
        )
        deadline, report = _scope.get()
        pack_ms = response.headers.get("X-Civ2-Pack-Ms")
        if report and pack_ms and re.fullmatch(r"[0-9]{1,7}(?:\.[0-9]{1,6})?", pack_ms):
            report("server_pack", float(pack_ms))
        if deadline is None:
            raw = response.read(LIMIT + 1)
        else:
            # A busy response can deliver small pieces indefinitely. Enforce
            # the same absolute deadline on each blocking read as on connect.
            raw = bytearray()
            while len(raw) <= LIMIT:
                left = _remaining("fetch", 30)
                sock = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
                if sock is not None:
                    sock.settimeout(left)
                part = response.read1(min(LIMIT + 1 - len(raw), 256 * 1024))
                if not part:
                    if response.length:
                        raise IncompleteRead(b"", response.length)
                    break
                raw.extend(part)
            _remaining("fetch", 30)
        digest = hashlib.sha256(raw).hexdigest()
        require(
            response.headers.get("ETag") == '"' + digest + '"'
            and (not expected or expected == digest),
            "export checksum mismatch",
        )
        advertised = response.headers.get("X-Civ2-Delta") == "1"
        require(request is None or advertised, "missing delta response")
        if capabilities is not None:
            capabilities["delta"] = advertised
        with measure("unpack"):
            return unpack(raw, delta=request is not None), digest


def unpack(raw, *, delta=False):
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
                and ((delta and n == "__delta__.json") or key.split("/")[0] in (
                    "session.json",
                    "spec.json",
                    "log.jsonl",
                    "turns.jsonl",
                    "saves",
                    "snapshots",
                    "pauses",
                    "executions",
                ))
                and stat.S_IFMT(i.external_attr >> 16) in (0, stat.S_IFREG),
                "unsafe entry",
            )
            seen.add(key)
            files[n] = z.read(i)
    return files


def manifest(files):
    return {n: [len(b), hashlib.sha256(b).hexdigest()] for n, b in files.items()}


@dataclass(frozen=True)
class _Verified:
    binding: tuple
    path: Path
    meta: dict
    files: dict
    prefix: object
    delta: bool


class SyncCache:
    """One trusted reader's most recent verified prefix. Never serialized or shared."""
    def __init__(self):
        self._last = None

    def _base(self, binding):
        state = self._last
        return state if state and state.binding == binding else None


def _delta_request(base):
    files = base.meta["files"]
    encoded = json.dumps(files, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return dict(v=1, id=base.meta["id"], base=hashlib.sha256(encoded).hexdigest(), files=files,
                head=json.loads(base.files[record_check.EXECUTION_HEAD]))


def _autosaves(session):
    """The native game rotates exactly two unreceipted files in the save directory."""
    prefix = session.get("prefix")
    if (not isinstance(prefix, str) or not prefix or prefix.startswith("root-")
            or re.search(r"[\\/:\x00-\x1f\x7f-\x9f]", prefix)):
        return set()
    names = (prefix + "_自动.SAV", prefix + "_自动2.SAV")
    return {"saves/" + n for n in names if n != session.get("latest_save")
            and n not in session.get("save_receipts", {})}


def _replacements(old, files):
    prior = json.loads(old["session.json"])
    current = json.loads(files.get("session.json", old["session.json"]),
                         object_pairs_hook=record_check.archive_object)
    require(current.get("prefix") == prior.get("prefix"), "autosave owner changed")
    rotating = _autosaves(prior) & _autosaves(current)
    return {"session.json", record_check.EXECUTION_HEAD} | {n for n in rotating if old.get(n)}


def _check_full_extension(old, files):
    # A full handoff cannot discard data already proven by a delta. Check
    # before legacy retention can fill in missing source files.
    require(old.keys() <= files.keys(), "missing archived file")
    mutable = _replacements(old, files)
    for name, data in old.items():
        value = files[name]
        if name in mutable:
            require(value, "empty replacement")
        elif name.endswith(".jsonl"):
            require(value.startswith(data), "changed log prefix")
        else:
            require(value == data, "changed archived file")


def _apply_delta(patch, request, base):
    """Only the verified local bytes can supply omitted files and log prefixes."""
    require("__delta__.json" in patch, "missing delta manifest")
    info = json.loads(patch.pop("__delta__.json"), object_pairs_hook=record_check.archive_object)
    require(type(info) is dict and set(info) == {"v", "id", "base", "files", "append"}
            and type(info["v"]) is int and info["v"] == 1 and info["id"] == request["id"]
            and info["base"] == request["base"], "wrong delta base")
    target, append = info["files"], info["append"]
    require(type(target) is dict and 0 < len(target) <= 8001 and target.keys() >= base.files.keys()
            and type(append) is list and all(type(k) is str for k in append)
            and len(set(append)) == len(append), "invalid delta inventory")
    require(all(type(v) is list and len(v) == 2 and type(v[0]) is int and 0 <= v[0] <= LIMIT
                and isinstance(v[1], str) and re.fullmatch("[0-9a-f]{64}", v[1])
                for v in target.values()) and sum(v[0] for v in target.values()) <= LIMIT,
            "invalid reconstructed size or digest")
    changed = {k for k in target if target[k] != base.meta["files"].get(k)}
    require(changed == patch.keys() and len({unicodedata.normalize("NFC", k).casefold() for k in target}) == len(target),
            "missing or extraneous delta entry")
    prior = changed & base.files.keys()
    tails = {k for k in prior if k.endswith(".jsonl")}
    require(set(append) == tails and prior - tails <= _replacements(base.files, patch)
            and all(patch[name] for name in prior - tails),
            "cannot replace an archived file")
    files = base.files.copy()
    for name, data in patch.items():
        if name.endswith(".jsonl"):
            require(not data or data.endswith(b"\n"), "partial log suffix")
        if name in tails:
            require(data and (not files[name] or files[name].endswith(b"\n")), "partial log prefix")
            data = files[name] + data
        require([len(data), hashlib.sha256(data).hexdigest()] == target[name], "delta content mismatch")
        files[name] = data
    return files, target


def _store_version_file(path, data, previous=None):
    # APFS copy-on-write keeps old evidence independent even if a file
    # is later overwritten. Unsupported volumes use an ordinary write.
    cloned = False
    if previous is not None and sys.platform == "darwin":
        import ctypes
        clone = getattr(ctypes.CDLL(None), "clonefile", None)
        if clone is not None:
            cloned = clone(os.fsencode(previous), os.fsencode(path), 1) == 0  # CLONE_NOFOLLOW
    if not cloned:
        with path.open("xb") as out:
            out.write(data)
    require(not path.is_symlink() and path.read_bytes() == data, "local write failed")


def read_version(root, gid, *, _verified=None):
    root = Path(root).resolve()
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    link = root / "games" / gid
    if not link.is_symlink():
        require(_verified is None and not link.exists(), "missing or unmanaged destination")
        return None, {}
    target = link.resolve(strict=True)
    require(
        target.parent.parent == root / "games" / ".versions" / gid and target.name == "data",
        "unexpected destination",
    )
    return _read_data(target, gid, _verified=_verified)


def _read_data(target, gid, *, _verified=None):
    index = target.parent / "manifest.json"
    require(not index.is_symlink() and index.is_file() and target.is_dir(), "unexpected version manifest")
    raw = index.read_bytes()
    meta = json.loads(raw, object_pairs_hook=record_check.archive_object)
    require(meta["id"] == gid, "wrong manifest")
    if _verified is not None:
        require(target == _verified.path and
                json.dumps(meta, sort_keys=True) == json.dumps(_verified.meta, sort_keys=True),
                "archive base changed")
    files = {}
    for p in target.rglob("*"):
        require(not p.is_symlink(), "local symlink")
        if not p.is_dir():
            require(p.is_file(), "unexpected local entry")
            files[p.relative_to(target).as_posix()] = p.read_bytes()
    if "storage" in meta:
        require(meta["status"] == "active" and "delta_base" in meta and
                files.pop(archive_store.MARKER, None) == archive_store.marker(raw),
                "invalid packed manifest")
        restored = archive_store.restore(target.parent.parent, meta["storage"], meta["files"])
        require(files.keys().isdisjoint(restored), "duplicate local file")
        files.update(restored)
    if _verified is not None:
        # Compare the actual published bytes, including unchanged objects.
        require(files.keys() == _verified.files.keys(), "local archive incomplete")
        require(files == _verified.files, "local archive changed")
        return meta, _verified.files.copy()
    require(manifest(files) == meta["files"], "checksum mismatch")
    session, executions = _inspect(files, gid, meta["title"])
    require(
        all(session[k] == meta[k] for k in ("turn", "status", "created", "updated")),
        "wrong manifest",
    )
    require("decisions" not in meta and meta.get("executions") == executions, "wrong execution manifest")
    return meta, files


def read_historical_pause(root, gid, version):
    """Read an immutable ancestor of the current public archive without repointing it."""
    root = Path(root).resolve()
    require(isinstance(version, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", version), "invalid version")
    current, latest = read_version(root, gid)
    require(current, "missing current archive")
    target = root / "games" / ".versions" / gid / version / "data"
    require(target.resolve(strict=True) == target, "unexpected version path")
    meta, files = _read_data(target, gid)
    require(meta["status"] == "paused" and meta["turn"] <= current["turn"]
            and all(meta[k] == current[k] for k in ("host", "title", "created", "id"))
            and json.loads(files["session.json"])["record_mode"] == json.loads(latest["session.json"])["record_mode"],
            "different archive history")
    for name, data in files.items():
        if name in ("turns.jsonl", "log.jsonl") or (name.startswith(record_check.EXECUTIONS) and name.endswith(".jsonl")):
            require(name in latest and latest[name].startswith(data), "historical log conflict")
        elif (name in ("spec.json", "saves/import.SAV") or name.startswith(("snapshots/", "pauses/"))
              or re.fullmatch(r"saves/[TP][0-9]+(?:-[0-9a-f]{8})?\.SAV", name)):
            require(latest.get(name) == data, "historical state conflict")
    return meta, files


def snapshot(files, turn):
    """Parse the original for integrity checks. Only project it when rendering a review."""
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


def pause_snapshot(files, name):
    require(re.fullmatch(r"pauses/[0-9a-f]{32}\.json\.gz", name), "invalid pause path")
    with gzip.GzipFile(fileobj=io.BytesIO(files[name])) as stream:
        data = stream.read(16 * 1024**2 + 1)
        require(len(data) <= 16 * 1024**2, "pause too large")
    board = json.loads(data, object_pairs_hook=record_check.archive_object)
    require(complete_snapshot(board), "incomplete pause")
    return board


def _check_pauses(files, session, executions, rows):
    receipts = session.get("save_receipts", {})
    snapshots = {}
    autosaves = _autosaves(session)
    for path in files:
        if path.startswith("saves/P") and path not in autosaves:
            name, data = path[6:], files[path]
            require(re.fullmatch(r"P\d{4}(?:-[0-9a-f]{8})?\.SAV", name)
                    and 1 <= int(name[1:5]) <= session["turn"] and data
                    and receipts.get(name) == dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest()),
                    "unverified historical pause")
        if path.startswith("pauses/"):
            snapshots[path] = pause_snapshot(files, path)["turn"]
            require(1 <= snapshots[path] <= session["turn"], "future pause")
    require(all("saves/" + name in files for name in receipts if name.startswith("P")), "missing pause save")
    saved = session.get("saved_seq")
    require(type(saved) is int and 0 <= saved <= len(rows)
            and session.get("saved_hash") == (rows[saved-1]["hash"] if saved else ""),
            "wrong save execution")
    point = session.get("pause")
    if "pause" not in session and session["status"] != "paused":
        return  # First run, before the first verified pause.
    require(isinstance(point, dict), "missing pause receipt")
    seq, turn, name = point["seq"], point["turn"], point["snapshot"]
    require(type(seq) is int and 0 <= seq <= executions["seq"] and type(turn) is int
            and point["save"] in receipts and point["save"][1:5] == f"{turn:04}"
            and snapshots.get(name) == turn and hashlib.sha256(files[name]).hexdigest() == point["sha256"],
            "wrong pause evidence")
    anchor = rows[seq-1]["hash"] if seq else ""
    require(point["hash"] == anchor, "wrong pause execution")
    if session["status"] == "paused":
        require(point["save"] == session["latest_save"] and turn == session["turn"]
                and point["instance_id"] == session["instance_id"]
                and seq == executions["seq"] and not record_check.unresolved(rows), "stale pause")
        require(not any(row["kind"] == "result" and row.get("dispatched") and row["turn"] == turn
                        for row in rows[session["saved_seq"]:]), "unsaved actions")


def inspect(files, gid, title):
    return _inspect(files, gid, title)[0]


def _inspect(files, gid, title):
    session, executions, _ = _inspect_prefix(files, gid, title)
    return session, executions


def _inspect_prefix(files, gid, title, base=None):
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
    record_check.version(session)
    require("saved_seq" in session and "saved_hash" in session, "missing execution position")
    require(all(re.fullmatch(
        r"session\.json|spec\.json|(?:turns|log)\.jsonl|executions/(?:head\.json|T[0-9]{4}\.jsonl)"
        r"|snapshots/T[0-9]{4}\.json(?:\.gz)?|pauses/[a-f0-9]{32}\.json\.gz|saves/[^/]+\.(?i:sav)", path)
        for path in files), "unexpected execution archive file")
    prior = base.files if base else {}
    for line in files.get("log.jsonl", b"")[len(prior.get("log.jsonl", b"")):].splitlines():
        try:
            json.loads(line, object_pairs_hook=record_check.archive_object)
        except (json.JSONDecodeError, UnicodeDecodeError):
            # Diagnostics are best-effort. Replay reports truncated lines.
            continue
    latest = session["latest_save"]
    require(latest == f"T{turn:04}.SAV" or re.fullmatch(rf"P{turn:04}(?:-[0-9a-f]{{8}})?\.SAV", latest),
            "inconsistent save")
    data = files.get("saves/" + latest)
    receipt = session.get("save_receipts", {}).get(latest)
    require(data and receipt == {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()},
            "unverified latest save")
    hook = record_check.archive_object
    turns = [json.loads(line, object_pairs_hook=hook)["turn"] for line in files["turns.jsonl"].splitlines()]
    require(
        turns
        and all(type(t) is int for t in turns)
        and (session.get("imported") or turns[0] == 1)
        and 1 <= turns[0] <= turn
        and turns == list(range(turns[0], turn + 1)),
        "missing turn",
    )
    if session.get("imported"):
        original = files.get("saves/import.SAV")
        require(original and session.get("save_receipts", {}).get("import.SAV") ==
                dict(bytes=len(original), sha256=hashlib.sha256(original).hexdigest())
                and int.from_bytes(original[28:30], "little") == turns[0], "unverified native import")
    else:
        require("saves/import.SAV" not in files, "unexpected native import")
    for t in turns:
        tag = f"T{t:04}"
        save = f"saves/{tag}.SAV"
        data = files.get(save)
        require(data, "missing save")
        receipt = session.get("save_receipts", {}).get(tag + ".SAV")
        checksum = (base.meta["files"][save][1] if data is prior.get(save)
                    else hashlib.sha256(data).hexdigest())
        require(receipt == {"bytes": len(data), "sha256": checksum},
                "turn save changed")
        name = f"snapshots/{tag}.json"
        require((name in files) != (name + ".gz" in files), "missing or duplicate snapshot")
        if name not in files:
            name += ".gz"
        if not base or t > base.meta["turn"] or files[name] is not prior.get(name):
            require(complete_snapshot(snapshot(files, t)), "incomplete player snapshot")
    build = base.prefix.extend if base else record_check.ExecutionPrefix
    prefix = build(files, gid, mode=session["record_mode"])
    executions = prefix.summary()
    _check_pauses(files, session, executions, prefix.rows)
    executions["format"] = "v2"
    return session, executions, prefix


def sync(
    root, gid, url, token="", *, host=None, title=None, minimum=1, validate=None, expected=None,
    cache=None, incremental=False, validate_rows=None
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
        with measure("lock"):
            if _scope.get()[0] is None:
                fcntl.flock(lock, fcntl.LOCK_EX)
            else:
                while True:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        time.sleep(_remaining("lock", .025))
        binding = (root, gid, url, host, title)
        known = cache._base(binding) if cache else None
        with measure("read_base"):
            prev, old = read_version(root, gid, _verified=known)
        # No optimistic POST to a legacy server. A rejected delta is never
        # downgraded to an unbound full response inside this transaction.
        delta = bool(incremental and known and known.delta and not expected)
        capabilities = {}
        def transfer(**options):
            with measure("fetch"):
                return fetch(gid, url, token, **options)

        if delta:
            request = _delta_request(known)
            # Only retry the same read with the same proven base. Never retry
            # application errors, bad ZIPs, or failed verification as new reads.
            patch, digest = retry(
                lambda: transfer(request=request, capabilities=capabilities),
                transport_only=True,
            )
            with measure("apply"):
                files, inventory = _apply_delta(patch, request, known)
        else:
            options = {"capabilities": capabilities} if cache else {}
            files, digest = retry(lambda: transfer(expected=expected, **options), transport_only=True)
            if (known and known.delta) or (prev and "delta_base" in prev):
                _check_full_extension(old, files)
        source = set(files)
        if prev:
            previous = old["turns.jsonl"].splitlines()
            require(
                files["turns.jsonl"].splitlines()[: len(previous)] == previous,
                "historical turn conflict",
            )
            require(prev["host"] == (host or url.rstrip("/")), "identity conflict")
        for n, b in old.items():
            if n == "saves/import.SAV" or re.fullmatch(r"saves/[TP][0-9]+(?:-[0-9a-f]{8})?\.SAV", n):
                require(files.setdefault(n, b) == b, "historical save conflict")
            elif n.startswith(("snapshots/", "pauses/")):
                require(files.setdefault(n, b) == b, "historical snapshot conflict")
            elif n.startswith(record_check.EXECUTIONS) and n.endswith(".jsonl"):
                # A consistent new chain alone cannot rule out replacement of a
                # previously verified line. Keep the prior bytes as the trust anchor.
                require(files.get(n, b"").startswith(b), "historical execution conflict")
        with measure("validate"):
            s, executions, prefix = _inspect_prefix(files, gid, title, known if delta else None)
        if prev:
            prior = json.loads(old["session.json"])
            require(s["record_mode"] == prior["record_mode"] and s.get("imported") == prior.get("imported"),
                    "execution mode changed")
            if delta:
                require(s.get("instance_id") == prior.get("instance_id") and
                        s.get("game_pid") == prior.get("game_pid"), "delta instance changed")
        require(s["turn"] >= minimum, "behind checkpoint")
        if validate:
            validate(s, files)
        if validate_rows:
            validate_rows(s, files, prefix.rows)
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
            files=inventory if delta else manifest(files),
            executions=executions,
        )
        if delta:
            # sha256 still names the exact transport body, not a synthetic ZIP.
            meta["delta_base"] = request["base"]
        if prev:
            require(
                all(meta[k] == prev[k] for k in ("created", "host", "title", "id"))
                and meta["turn"] >= prev["turn"]
                and meta["updated"] >= prev["updated"],
                "identity conflict or older source",
            )
        pointer = root / "games" / gid
        compact = delta and s["status"] == "active" and not meta["retained"]
        # A duplicate response with identical transport and logical contents
        # may reuse the exact previously verified version.
        if compact and "storage" in prev and meta == {k:v for k,v in prev.items() if k != "storage"}:
            meta = prev
        if meta != prev:
            stage = Path(tempfile.mkdtemp(dir=versions))
            tmp = stage / "pending"
            path = stage / "data"
            published = False
            try:
                with measure("write"):
                    if compact:
                        mutable = {"session.json", record_check.EXECUTION_HEAD} | _autosaves(s)
                        meta["storage"] = archive_store.append(
                            versions, prev.get("storage"), old, files, mutable)
                    dirs = set()
                    for n, b in files.items():
                        if compact and n not in mutable:
                            continue
                        p = path / n
                        if p.parent not in dirs:
                            p.parent.mkdir(parents=True, exist_ok=True)
                            dirs.add(p.parent)
                        source_file = pointer / n if old.get(n) == b and len(b) >= 65536 else None
                        _store_version_file(p, b, source_file)
                    raw = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode()
                    (stage / "manifest.json").write_bytes(raw)
                    if compact:
                        _store_version_file(path / archive_store.MARKER, archive_store.marker(raw))
                        # Validate staged content before exposing the pointer.
                        staged = _Verified(binding, path, meta, files, prefix, True)
                        _read_data(path, gid, _verified=staged)
                    tmp.symlink_to(stage.relative_to(root / "games") / "data")
                with measure("publish"):
                    os.replace(tmp, pointer)
                    published = True
            finally:
                if not published:
                    shutil.rmtree(stage, ignore_errors=True)
        else:
            path = pointer.resolve(strict=True)
        if cache is not None:
            enabled = (capabilities.get("delta") is True and not meta["retained"] and
                       s["record_mode"] == "managed" and not s.get("imported") and s["status"] == "active")
            cache._last = _Verified(binding, path, copy.deepcopy(meta), files.copy(), prefix, enabled)
        return meta


def _pick(obj, keys):
    """Copy scalar fields only, never an unexamined nested object."""
    return {k: obj[k] for k in keys.split() if k in obj and type(obj[k]) in (int, str, bool, type(None))}


def _rows(obj, name, keys):
    values = obj.get(name)
    if isinstance(values, list):
        return [_pick(r, keys) for r in values if isinstance(r, dict)]
    return []


def _visible_windows(obj):
    require(player_windows(obj), "invalid player window")
    result = {key: obj[key] for key in ("dialog", "notice", "city_window", "tax_window") if key in obj}
    if result.get("dialog"):
        result["dialog"] = {k: v for k, v in result["dialog"].items() if k != "file"}
    return result


def _visible_board(board):
    require(player_snapshot(board), "invalid player snapshot")
    return {**board, **_visible_windows(board)}


def _visible_execution(row, verified):
    # Hash/prev identify the original chained records, not this projection.
    out = _pick(row, "v id instance_id turn seq kind request_id at source prev hash "
                "command ok error effect raw_ok raw_error dispatched acknowledgement "
                "action_applied requires_response window_resolved turn_before turn_after turn_advanced "
                "observation_error confirms from_turn evidence_request_id observed_turn action_digest")
    args = row.get("args")
    if isinstance(args, dict):
        out["args"] = _pick(args, "unit x y city order item item_id tax science assignment dialog_id option text")
        if isinstance(args.get("edits"), list) and all(isinstance(x, str) for x in args["edits"]):
            out["args"]["edits"] = args["edits"]
    if isinstance(row.get("snapshot"), dict):
        out["snapshot"] = _visible_board(row["snapshot"])
        verified = out["snapshot"].get("player_view") == 1
    if verified:
        out.update(_pick(row, "dialog_id expired_dialog_id labor_verified action_path"))
        if isinstance(row.get("labor_attempt"), dict):
            out["labor_attempt"] = _pick(row["labor_attempt"], "v city x y assignment game_pid turn stage input closed")
        out.update(_visible_windows(row))
        if isinstance(row.get("context"), dict):
            out["context"] = _visible_windows(row["context"])
    return out


def _visible_config(spec):
    if not isinstance(spec, dict):
        return None
    result = _pick(spec, "start map_size difficulty civs barbarians rules gender tribe leader city_style title id")
    for key, fields in (("map_size", "width height"), ("world", "land form climate temperature age")):
        if isinstance(spec.get(key), dict):
            result[key] = _pick(spec[key], fields)
    return result


def review(root, gid, turn=None):
    """Summarize locally. Return executions and a player view only for a requested turn."""
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", gid), "invalid id")
    meta, files = read_version(root, gid)
    require(meta, "not archived")
    session = json.loads(files["session.json"])
    prefix = record_check.EXECUTIONS
    rows = [json.loads(line) for line in files["turns.jsonl"].splitlines()]
    if turn is not None:
        require(type(turn) is int and 1 <= turn <= 9999, "invalid replay turn")
        rows = [row for row in rows if row["turn"] == turn]
        # An early prompt can precede the first safe save for this turn.
        if not rows:
            require(f"{prefix}T{turn:04}.jsonl" in files, "turn not archived")
            rows = [{"turn": turn}]
    # The diagnostic log is best-effort. A partial last line must not
    # conceal a separately verified execution chain or a stable player board.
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
        status=session["status"] if isinstance(session.get("status"), str) else None,
        config=_visible_config(session.get("spec")),
        latest_save="saves/" + session["latest_save"],
        commands=commands,
        invalid_commands=invalid_commands,
        executions=meta["executions"],
        turns=[],
    )
    report["record_mode"] = session["record_mode"]
    for row in rows:
        tag = f'T{row["turn"]:04}'
        entry = _pick(row, "turn time year gold tax science lux government research techs units")
        if "cities" in row:
            entry["cities"] = _rows(row, "cities", "name size building")
        if "diplomacy" in row:
            entry["diplomacy"] = _rows(row, "diplomacy", "civ name status embassy")
        if type(row.get("player_view")) is int and row["player_view"] == 1:
            entry.update(_pick(row, "player_view foreign_cities"))
            if (all(type(row.get(k)) is int for k in ("beakers", "cost"))
                    and row["cost"] > 0 and 0 <= row["beakers"] <= row["cost"]):
                entry.update(_pick(row, "beakers cost"))
        name = f"{prefix}{tag}.jsonl"
        lines = files.get(name, b"")
        entry["execution_file"] = name if lines else None
        entry["execution_count"] = lines.count(b"\n")
        saved = f"saves/{tag}.SAV"
        entry["save"] = saved if saved in files and row["turn"] <= session["turn"] else None
        if turn is not None:
            board = _visible_board(snapshot(files, turn)) if entry["save"] else None
            entry["snapshot"] = board
            verified = board is not None and board.get("player_view") == 1
            entry["executions"] = [_visible_execution(json.loads(line), verified) for line in lines.splitlines()]
        report["turns"].append(entry)
    return report


def verify(root, gid):
    meta, _ = read_version(root, gid)
    require(meta, "no local archive")
    return meta


def retry(action, *, transport_only=False):
    for attempt in range(3):
        try:
            return action()
        except ArchiveTimeout:
            raise
        except (OSError, ValueError, zipfile.BadZipFile, EOFError, KeyError, HTTPException) as exc:
            if isinstance(exc, HTTPError):
                exc.close()
                transient = exc.code in (502, 503, 504)
            else:
                transient = isinstance(exc, (URLError, TimeoutError, ConnectionError, IncompleteRead))
            if attempt == 2 or (transport_only and not transient):
                raise
            with measure("retry_wait"):
                delay = 1 + attempt
                if _remaining("retry_wait", delay) < delay:
                    raise ArchiveTimeout("retry_wait") from exc
                time.sleep(delay)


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
    parser.add_argument("--turn", type=int, help="replay only: include this turn's executions and state")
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
