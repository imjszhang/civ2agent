"""A match folder and the one lock that says a match is open."""
import hashlib
import json
import os
import re
import time
import uuid
from pathlib import Path

from civ2lib.config import games_dir
from civ2lib import record_check
from civ2lib.pipe import fail

class SessionError(Exception):
    def __init__(self, error, reason, **extra):
        super().__init__(reason)
        self.response = fail(error, reason, **extra)


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def write_json(path, value):
    """Whole-file writes only, so a reader never sees half a file."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def append_jsonl(path, value):
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False) + "\n")


def read_jsonl(path):
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 16), b""):
            digest.update(chunk)
    return digest.hexdigest()


# --- folders and the lock -------------------------------------------------

def session_dir(text):
    path = Path(text).resolve()
    if not (path / "session.json").is_file():
        raise SessionError("usage", f"{path} 不是游戏局目录（没有 session.json）")
    return path


def load(path, *, allow_review=False):
    """Only the game list accepts the separate, non-playable review format."""
    file = path / "session.json"
    if file.is_symlink() or path.is_symlink():
        raise ValueError("invalid session location")
    session = json.loads(file.read_text(encoding="utf-8"), object_pairs_hook=record_check.archive_object)
    if not isinstance(session, dict):
        raise ValueError("invalid session object")
    if session.get("id") != path.name:
        raise SessionError("wrong_game", "游戏局记录与局号不符")
    if any((path / name).exists() for name in ("agent", "brief.md", "runs", "runs.jsonl", "decisions")):
        raise ValueError("mixed execution history")
    if "review_only" in session or "review_format" in session:
        if (allow_review and session.get("review_only") is True and type(session.get("review_format")) is int
                and session["review_format"] == 2 and session.get("status") == "paused"
                and session.keys() <= {"id", "title", "turn", "year", "created", "identity", "status",
                                       "review_only", "review_format"}):
            return session
        raise ValueError("not a playable game")
    record_check.version(session)
    head = path / record_check.EXECUTION_HEAD
    if not head.is_file() or head.is_symlink() or head.parent.is_symlink():
        raise ValueError("missing or invalid execution history")
    return session


def create(path, session):
    record_check.version(session)
    (path / record_check.EXECUTIONS).mkdir()
    write_json(path / record_check.EXECUTION_HEAD, dict(seq=0, hash=""))
    save(path, session)


def save(path, session):
    write_json(path / "session.json", session)


def started(session):
    """The match got going: its identity is known and setup is behind it."""
    return bool(session.get("identity")) and session.get("status") not in ("setup", "starting", "failed")


def lock_path():
    return games_dir() / ".active"


def live_lock():
    """Only a missing lock means idle. A stale or unreadable lock needs recovery."""
    file = lock_path()
    try:
        if file.is_symlink():
            raise ValueError("link")
        lock = json.loads(file.read_text(encoding="utf-8"))
        if not isinstance(lock, dict) or not isinstance(lock.get("dir"), str) or not lock["dir"]:
            raise ValueError("invalid lock")
        if not isinstance(lock.get("id"), str) or not lock["id"]:
            raise ValueError("invalid id")
        return lock
    except FileNotFoundError:
        return None
    except (ValueError, OSError) as exc:
        raise SessionError("game_fault", "无法确认活动锁，保留现场供核对") from exc


def take_lock(path, session):
    """Publish a complete lock exclusively. A new run, even of this game, gets its own ID."""
    path = path.resolve()
    if path.parent != games_dir().resolve() or path.name != session.get("id"):
        raise SessionError("wrong_game", "游戏局目录与局号不符")
    lock = lock_path()
    lock.parent.mkdir(parents=True, exist_ok=True)
    run = uuid.uuid4().hex
    record = {"id": path.name, "dir": str(path), "since": now(), "instance_id": run}
    tmp = lock.with_name(".lock-" + run)
    try:
        tmp.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        # Link an already complete file. O_EXCL followed by write can leave an empty lock.
        os.link(tmp, lock)
    except FileExistsError:
        active = live_lock()
        if active is not None and active["id"] == path.name and Path(active["dir"]).resolve() == path \
                and active.get("instance_id") and active["instance_id"] == session.get("instance_id"):
            return active
        raise SessionError("illegal", "游戏局的锁正在被占用，先核对现场")
    finally:
        tmp.unlink(missing_ok=True)
    session["instance_id"] = run
    return record


def locked_session(active, path):
    if path.parent != games_dir().resolve() or path.name != active.get("id"):
        raise SessionError("wrong_game", "进行中的游戏局与锁定目录不符")
    try:
        session = load(path)
    except (ValueError, OSError) as exc:
        raise SessionError("game_fault", "活动局记录缺失或损坏，保留锁") from exc
    if session.get("id") != active["id"] or not active.get("instance_id") \
            or session.get("instance_id") != active["instance_id"]:
        raise SessionError("wrong_game", "游戏局记录或运行实例与锁不符")
    return session


def require_active(expected_id=None, expected_instance=None):
    active = live_lock()
    if not active:
        raise SessionError("illegal", "没有进行中的游戏局；用 new 或 resume")
    path = Path(active["dir"]).resolve()
    session = locked_session(active, path)
    if (expected_id is not None and expected_id != session["id"]) or \
            (expected_instance is not None and expected_instance != session["instance_id"]):
        raise SessionError("wrong_game", "预期局号或实例与当前游戏局不符")
    return path, session


def new_id(slug):
    stamp = time.strftime("%Y%m%d-%H%M%S")
    slug = re.sub(r"[^a-z0-9-]+", "-", (slug or "").lower()).strip("-")[:32]
    return f"{stamp}-{slug}" if slug else stamp

