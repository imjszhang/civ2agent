"""A match folder and the one lock that says a match is open."""
import hashlib
import json
import os
import re
import time
import uuid
from pathlib import Path

from civ2lib.config import GamePathError, check_location, games_dir, private_path, slot
from civ2lib import atomic, record_check
from civ2lib.pipe import fail

class SessionError(Exception):
    def __init__(self, error, reason, **extra):
        super().__init__(reason)
        self.response = fail(error, reason, **extra)


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def write_json(path, value):
    """Whole-file writes only, so a reader never sees half a file."""
    atomic.replace(path, json_bytes(value))


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()


def checkpoint_path(path):
    return path.parent / (".checkpoint-" + path.name + ".pending")


def has_checkpoint(path):
    # Old, unbound .tmp files are evidence, never an implicit grant to adopt
    # or overwrite a session. Do not treat an inaccessible link as absence.
    for file in (path / "session.json.tmp", checkpoint_path(path)):
        try:
            file.lstat()
        except FileNotFoundError:
            continue
        if file.name == "session.json.tmp":
            raise SessionError("game_fault", "存在未核实的旧会话临时文件，保留现场")
        return True
    return False


def require_settled(path):
    if has_checkpoint(path):
        raise SessionError("game_fault", "存盘尚未提交，保留现场并停止派发", dispatched=False)


def append_jsonl(path, value):
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False) + "\n")


def read_jsonl(path):
    try:
        lines = atomic.read(path).decode().splitlines()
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

def check_match_dir(path):
    selected = slot()
    if not selected:
        check_location(path)
        return
    path = Path(path).absolute()
    if path.parent != selected.games or path.name.endswith((" ", ".")) or ":" in path.name:
        raise SessionError("wrong_game", "游戏局不在本实例目录中")
    try:
        private_path(path, directory=True)
        for directory in ("saves", "backup", "executions", "pauses", "snapshots"):
            private_path(path / directory, directory=True, optional=True)
        for name in ("session.json", "session.json.tmp", "spec.json", "log.jsonl", "turns.jsonl"):
            private_path(path / name, optional=True)
    except (OSError, GamePathError) as exc:
        raise SessionError("wrong_game", "实例游戏局目录包含无效路径") from exc


def check_save_path(folder, file):
    """Only the active match's own native files can enter a Windows file dialog."""
    if not slot():
        return
    check_match_dir(folder)
    if file.parent != folder / "saves" or file.suffix.lower() != ".sav" or ":" in file.name:
        raise SessionError("wrong_game", "存档不在本实例的当前游戏局中")
    try:
        private_path(file.parent, directory=True)
        private_path(file, optional=True)
    except (OSError, GamePathError) as exc:
        raise SessionError("wrong_game", "不能使用链接存档或其他实例的存档") from exc


def session_dir(text):
    check_match_dir(text)
    path = Path(text).resolve()
    if not (path / "session.json").is_file():
        raise SessionError("usage", f"{path} 不是游戏局目录（没有 session.json）")
    return path


def load(path, *, allow_review=False):
    """Only the game list accepts the separate, non-playable review format."""
    check_match_dir(path)
    file = path / "session.json"
    if file.is_symlink() or path.is_symlink():
        raise ValueError("invalid session location")
    session = json.loads(atomic.read(file), object_pairs_hook=record_check.archive_object)
    if not isinstance(session, dict):
        raise ValueError("invalid session object")
    if session.get("id") != path.name:
        raise SessionError("wrong_game", "游戏局记录与局号不符")
    selected = slot()
    if "slot_id" in session and (not selected or session["slot_id"] != selected.id):
        raise SessionError("wrong_game", "游戏局记录与实例不符")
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
    check_match_dir(path)
    selected = slot()
    if selected:
        session["slot_id"] = selected.id
    (path / record_check.EXECUTIONS).mkdir()
    write_json(path / record_check.EXECUTION_HEAD, dict(seq=0, hash=""))
    save(path, session)


def save(path, session):
    require_settled(path)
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
        selected = slot()
        if selected:
            private_path(file)
        if file.is_symlink():
            raise ValueError("link")
        lock = json.loads(atomic.read(file), object_pairs_hook=record_check.archive_object)
        if not isinstance(lock, dict) or not isinstance(lock.get("dir"), str) or not lock["dir"]:
            raise ValueError("invalid lock")
        if not isinstance(lock.get("id"), str) or not lock["id"]:
            raise ValueError("invalid id")
        if selected:
            path = Path(lock["dir"])
            if (not path.is_absolute() or path.name != lock["id"] or
                    not re.fullmatch("[a-f0-9]{32}", str(lock.get("instance_id")))):
                raise ValueError("invalid slot lock")
            check_match_dir(path)
        return lock
    except FileNotFoundError:
        return None
    except (ValueError, OSError, GamePathError) as exc:
        raise SessionError("game_fault", "无法确认活动锁，保留现场供核对") from exc


def take_lock(path, session):
    """Publish a complete lock exclusively. A new run, even of this game, gets its own ID."""
    check_match_dir(path)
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
    selected = slot()
    if selected and session.get("slot_id") != selected.id:
        raise SessionError("wrong_game", "活动游戏局缺少实例归属")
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
    # Independent machines/slots can start on the same second. Keep the
    # traditional prefix for sorting and include ownership before any slug.
    selected = slot()
    if selected:
        stamp += "-" + selected.id + "-" + uuid.uuid4().hex[:8]
    slug = re.sub(r"[^a-z0-9-]+", "-", (slug or "").lower()).strip("-")[:32]
    return f"{stamp}-{slug}" if slug else stamp

