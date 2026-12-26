"""Commit files for one verified save, under the active match's turn-writer lock.

There is no callback to the native Save command in this module. An intent
alone can only block. A prepared record contains everything needed to finish
publication, including the *original* player board and native receipt.
"""
import gzip
import hashlib
import json
import re

from civ2lib import atomic, record_check
from civ2lib.board import complete_snapshot, without_lease
from civ2lib.config import private_path
from civ2lib.store import SessionError, checkpoint_path, has_checkpoint, json_bytes, lock_path, require_active


def _check(ok):
    if not ok:
        raise SessionError("game_fault", "存盘提交记录或现场不一致，保留原件，未再次存盘")


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _encode(body):
    return json.dumps(body, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def _read(path, optional=False):
    private_path(path, optional=optional)
    try:
        return atomic.read(path)
    except FileNotFoundError:
        if not optional:
            raise
        return None


def snapshot_files(turn):
    name = f"snapshots/T{turn:04d}.json"
    return name, name + ".gz"


def compressed(state):
    return gzip.compress(_encode(without_lease(state)), compresslevel=3, mtime=0)


def snapshot(state, every):
    plain, zipped = snapshot_files(state["turn"])
    if state["turn"] == 1 or state["turn"] % every == 0:
        return plain, json_bytes(without_lease(state))
    return zipped, compressed(state)


def begin(path, session, turn, head, pause, prior):
    """Fence even a crash just after dispatch, before the game sent its receipt."""
    origin = _read(path / "session.json")
    _check(json.loads(origin) == session)
    intent = dict(version=1, id=path.name, instance=session["instance_id"], pid=session["game_pid"],
                  turn=turn, head=head, pause=pause, lock=_digest(_read(lock_path())), old=_digest(origin),
                  prefix=_digest(prior))
    # A short or empty file is also a fence. Never reuse another writer's intent.
    with checkpoint_path(path).open("xb") as stream:
        atomic.sync_write(stream, _encode(intent))
    return intent


def prepare(path, intent, session, state, staged, row, result):
    journal = checkpoint_path(path)
    _check(_read(journal) == _encode(intent))
    data = dict(intent, session=session, board=without_lease(state), staged=staged, row=row, result=result)
    raw = _encode(data)
    # Digest the exact byte stream. JSON key order is retained for byte-identical
    # snapshot and pause output on recovery.
    atomic.replace(journal, _digest(raw).encode() + b"\n" + raw)
    return data


def prepared(path):
    digest, separator, raw = _read(checkpoint_path(path)).partition(b"\n")
    _check(separator and digest == _digest(raw).encode())
    return json.loads(raw, object_pairs_hook=record_check.archive_object)


def _stable(state):
    # A notification can fade during a Save. Keep its original value in the
    # snapshot. Unlike a reload, an in-place commit must retain entity IDs.
    return {k: v for k, v in state.items() if k not in ("notice", "lease", "background")}


def _guard(path, data):
    _check(has_checkpoint(path) and not (path.parent / (".turn-" + path.name + ".pending")).exists()
           and json.loads(_read(path / record_check.EXECUTION_HEAD), object_pairs_hook=record_check.archive_object)
           == data["head"] and _digest(_read(lock_path())) == data["lock"])
    active, current = require_active(path.name, data["instance"])
    _check(active == path)
    return current


def _check_candidate(current, data):
    """Recovery can install a checkpoint, never a new owner or a new game."""
    session = data["session"]
    result = data["result"]
    mutable = {"updated", "turn", "year", "saved_turn", "saved_year"}
    if data["staged"]:
        mutable.update(("latest_save", "saves", "save_receipts", "saved_progress", "saved_seq", "saved_hash"))
    if data["pause"]:
        mutable.add("pause")
    if not current.get("redirected"):
        mutable.update(("redirected", "save_layout", "root_files"))
    _check({k: v for k, v in session.items() if k not in mutable} ==
           {k: v for k, v in current.items() if k not in mutable})
    _check(result["ok"] is True and result["verified"] is True and session["redirected"] is True
           and result["saved"] == (session["latest_save"] if data["staged"] else None)
           and all(result[k] == session[k] for k in ("id", "instance_id", "game_pid", "turn", "year", "latest_save")))


def publish(path, data, head, live, *, recovering=False):
    from civ2lib import saves

    session = data["session"]
    state, turn = data["board"], data["turn"]
    _check(data["version"] == 1 and data["id"] == path.name == session["id"]
           and data["instance"] == session["instance_id"] and data["pid"] == session["game_pid"]
           and data["head"] == head and session["status"] == "active"
           and session["saved_turn"] == session["turn"] == turn == state["turn"] == live["turn"]
           and session["saved_year"] == session["year"] == state["year"] == live["year"]
           and state["game_pid"] == live["game_pid"] == data["pid"] and not state.get("lease"))
    expected = json_bytes(session)
    old = _read(path / "session.json")
    committed = old == expected
    _check(committed or _digest(old) == data["old"])
    current = _guard(path, data)
    _check(current == json.loads(old))
    _check_candidate(current, data)
    if recovering:
        _check(complete_snapshot(state) and complete_snapshot(live) and _stable(state) == _stable(live))
        # The journal may outlive its writer. Verify the historical native
        # prefix before exposing a new tip, not just the last native file.
        for name in current["saves"]:
            _check(re.fullmatch(r"(?:[TP]\d{4}(?:-[0-9a-f]{8})?|import)\.SAV", name))
            info = current["save_receipts"][name]
            _check(info and session["save_receipts"][name] == info)
            saves.validate_native(path / "saves" / name, expected=info)

    latest = session["latest_save"]
    _check(re.fullmatch(rf"(?:T{turn:04d}|P{turn:04d}(?:-[0-9a-f]{{8}})?)\.SAV", latest))
    target = path / "saves" / latest
    receipt = session["save_receipts"][latest]
    _check(receipt and session["saves"][-1] == latest)
    staged = data["staged"]
    if staged:
        _check(re.fullmatch(r"s[0-9a-f]{7}\.SAV", staged))
        _check(session["saved_progress"] == saves.progress(state)
               and session["saved_seq"] == head["seq"] and session["saved_hash"] == head["hash"])
        if not committed:
            _check(session["saves"] == current["saves"] + [latest] and
                   session["save_receipts"] == {**current.get("save_receipts", {}), latest: receipt})
    row = data["row"]
    turns = path / "turns.jsonl"
    current_rows = _read(turns, optional=True) or b""
    outputs = []
    if row is not None:
        _check(staged and latest.startswith("T") and row == dict(saves.turn_line(state), time=row["time"]))
        line = json.dumps(row, ensure_ascii=False).encode() + b"\n"
        if _digest(current_rows) == data["prefix"]:
            outputs.append((turns, current_rows + line))
        else:
            _check(current_rows.endswith(line) and _digest(current_rows[:-len(line)]) == data["prefix"])
        file, blob = snapshot(state, saves.SNAPSHOT_EVERY)
        _check(not any(_read(path / f, optional=True) is not None for f in snapshot_files(turn) if f != file))
        outputs.append((path / file, blob))
    else:
        _check(_digest(current_rows) == data["prefix"])
        saves._check_history(path, session, turn)
        original = f"T{turn:04d}.SAV"
        saves.validate_native(path / "saves" / original, turn, session["save_receipts"][original])

    if data["pause"]:
        pause = session["pause"]
        blob = compressed(state)
        _check(re.fullmatch(r"pauses/[0-9a-f]{32}\.json\.gz", pause["snapshot"])
               and pause["instance_id"] == data["instance"]
               and pause["sha256"] == _digest(blob) and pause["save"] == latest and pause["turn"] == turn
               and pause["seq"] == head["seq"] and pause["hash"] == head["hash"])
        outputs.append((path / pause["snapshot"], blob))

    # An already published component must match exactly. Never replace a
    # conflicting snapshot, repair missing history or adopt an unowned SAV.
    missing = []
    for file, blob in outputs:
        private_path(file.parent, directory=True, optional=True)
        prior = _read(file, optional=True)
        if prior is None or file == turns:
            _check(not committed)
            missing.append((file, blob))
        else:
            _check(prior == blob)
    if staged:
        tmp = target.with_name(staged)
        private_path(tmp, optional=True)
        private_path(target, optional=True)
        if tmp.exists():
            _check(not committed and not target.exists())
            saves.validate_native(tmp, turn, receipt)
            atomic.retry(tmp.rename, target)
    saves.validate_native(target, turn, receipt)
    for file, blob in missing:
        file.parent.mkdir(exist_ok=True)
        atomic.replace(file, blob, path.parent)
        _check(_read(file) == blob)
    _check(_guard(path, data) == current and prepared(path) == data)
    if not committed:
        atomic.replace(path / "session.json", expected, path.parent)
    _check(_read(path / "session.json") == expected and _guard(path, data) == session)
    atomic.retry(checkpoint_path(path).unlink)
