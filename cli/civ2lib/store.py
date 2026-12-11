"""A match folder and the one lock that says a match is open."""
import hashlib
import json
import os
import re
import time
from pathlib import Path

from civ2lib.config import active_session, games_dir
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


def load(path):
    return json.loads((path / "session.json").read_text(encoding="utf-8"))


def save(path, session):
    write_json(path / "session.json", session)


def started(session):
    """The match got going: its identity is known and setup is behind it."""
    return bool(session.get("identity")) and session.get("status") not in ("setup", "starting", "failed")


def lock_path():
    return games_dir() / ".active"


def live_lock():
    """The lock whose directory is still there. A lock pointing nowhere is removed."""
    active = active_session()
    if not active:
        return None
    directory = active.get("dir")
    if isinstance(directory, str) and Path(directory).is_dir():
        return active
    lock_path().unlink(missing_ok=True)
    return None


def take_lock(path, session):
    """Create the lock exclusively. The same game may take it again; a lock
    whose directory is gone is replaced."""
    path = Path(path).resolve()
    lock = lock_path()
    lock.parent.mkdir(parents=True, exist_ok=True)
    record = {"id": session["id"], "dir": str(path), "since": now()}
    for _ in range(3):
        try:
            with lock.open("x", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False, indent=2) + "\n")
            return
        except FileExistsError:
            active = live_lock()
            if active is None:
                continue
            if Path(active["dir"]).resolve() == path:
                write_json(lock, record)
                return
            raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    raise SessionError("illegal", "游戏局的锁正在被占用，先 close")


def require_active():
    active = active_session()
    if not active:
        raise SessionError("illegal", "没有进行中的游戏局；用 new 或 resume")
    path = Path(active["dir"]).resolve()
    if not (path / "session.json").is_file():
        raise SessionError("game_fault", f"锁指向的目录不是游戏局：{path}")
    return path, load(path)


def new_id(slug):
    stamp = time.strftime("%Y%m%d-%H%M%S")
    slug = re.sub(r"[^a-z0-9-]+", "-", (slug or "").lower()).strip("-")[:32]
    return f"{stamp}-{slug}" if slug else stamp

