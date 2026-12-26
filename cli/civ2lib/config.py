"""Where the game is installed, and where this agent keeps its matches."""
import hashlib
import json
import os
import re
import stat
from functools import lru_cache
from pathlib import Path
from typing import NamedTuple
from civ2lib.slot_profile import PROFILE
from civ2lib import atomic

AGENT_ROOT = Path(__file__).resolve().parents[2]
GAME_FILE = AGENT_ROOT / "game.json"

class GamePathError(Exception):
    """The Civ2 install could not be resolved. The message is the reason to show."""


DOTENV_FILE = AGENT_ROOT / ".env"
# The dashboard sets this for one call. A value in .env would outlive that call.
SLOT_ENV = "CIV2AGENT_SLOT_DIR"
DOTENV_SKIP = frozenset({SLOT_ENV, "CIV2AGENT_LEASE", "CIV2_EXPECTED_ID", "CIV2_EXPECTED_INSTANCE", "CIV2_EXPECTED_TURN", "CIV2_EXPECTED_PID", "CIV2_REQUEST_ID"})
_dotenv_error = None


class Slot(NamedTuple):
    root: Path
    id: str
    game: Path
    home: Path
    games: Path


def private_path(path, *, directory=False, optional=False):
    """Do not follow junctions, links or aliases into a second installation."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        if optional:
            return
        raise
    if (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1)):
        raise GamePathError("实例路径不是独立的普通目录或文件")


def check_location(path):
    """Recognize a prepared copy even through an alias or with the selector unset."""
    selected = slot()
    target = Path(path).resolve()
    child = None
    for directory in (target, *target.parents):
        if selected and directory == selected.root:
            return
        # Only inspect plausible instance roots, including renamed copies.
        check = child in (None, "game", "home") or re.fullmatch("[0-9a-f]{12}", directory.name, re.I)
        child = directory.name.lower()
        if not check:
            continue
        try:
            (directory / "slot.json").lstat()
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError as exc:
            raise GamePathError("无法核实实例目录归属") from exc
        raise GamePathError("不能从默认环境或其他实例访问游戏副本，请核对 CIV2AGENT_SLOT_DIR")


def validate_environment():
    """Check explicit overrides before even serving the gateway's tools handshake."""
    selected = slot()
    if not selected:
        for key in ("CIV2AGENT_GAME", "CIV2AGENT_HOME", "CIV2AGENT_GAMES_DIR"):
            if os.environ.get(key):
                path = Path(os.environ[key]).expanduser()
                check_location(AGENT_ROOT / path if key == "CIV2AGENT_GAME" else path)
    return selected


@lru_cache(maxsize=4)
def _exe_digest(path, stamp):
    # A CLI invocation makes many pipe calls. Hash once per executable revision.
    return hashlib.sha256(path.read_bytes()).hexdigest()


def slot():
    """The selector is process-only. A present but invalid selector never means default."""
    raw = os.environ.get(SLOT_ENV)
    if raw is None:
        return None
    root = Path(raw)
    if (not root.is_absolute() or not re.fullmatch("[0-9a-f]{12}", root.name)
            or raw.replace("/", os.sep) != str(root) or raw.startswith(("//", "\\\\"))
            or any(p.endswith((" ", ".")) or ":" in p for p in root.parts[1:])):
        raise GamePathError("CIV2AGENT_SLOT_DIR 需要绝对本地路径和 12 位小写十六进制实例号")
    try:
        if os.name == "nt":
            import ctypes
            if ctypes.windll.kernel32.GetDriveTypeW(root.anchor) != 3:  # DRIVE_FIXED
                raise GamePathError("实例目录需要本地固定磁盘")
            for parent in root.parents:
                private_path(parent, directory=True)
        private_path(root, directory=True)
        root = root.resolve(strict=True)
        if root.name != Path(raw).name:
            raise GamePathError("实例目录名不一致")
        selected = Slot(root, root.name, root / "game", root / "home", root / "home" / "games")
        for key, directory in (("CIV2AGENT_GAME", selected.game), ("CIV2AGENT_HOME", selected.home),
                               ("CIV2AGENT_GAMES_DIR", selected.games)):
            private_path(directory, directory=True)
            if key in os.environ and Path(os.environ[key]) != directory:
                raise GamePathError(f"{key} 与实例目录不一致")
        exe = selected.game / "civ2.exe"
        marker = root / "slot.json"
        private_path(exe)
        private_path(marker)
        info = exe.stat()
        data = json.loads(marker.read_text(encoding="utf-8"))
        if (not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 2
                or data.get("profile") != PROFILE
                or data.get("slot") != selected.id or not re.fullmatch("[0-9a-f]{64}", str(data.get("source_sha256")))
                or data.get("exe_sha256") != _exe_digest(exe, (info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))):
            raise GamePathError("实例清单与游戏文件不符")
        return selected
    except (OSError, ValueError, RuntimeError) as exc:
        raise GamePathError("无法核实实例目录、清单和游戏文件") from exc


def _dotenv_value(raw):
    """The text after '=', or None when a quoted value never closes."""
    if raw[:1] in "'\"":
        quote = raw[0]
        body = []
        index = 1
        while index < len(raw):
            char = raw[index]
            if quote == '"' and char == "\\" and index + 1 < len(raw):
                nxt = raw[index + 1]
                mapped = {"n": "\n", "r": "\r", "t": "\t", "\\": "\\", '"': '"'}.get(nxt)
                if mapped is None:
                    body.append("\\")
                    body.append(nxt)
                else:
                    body.append(mapped)
                index += 2
                continue
            if char == quote:
                rest = raw[index + 1 :].strip()
                if rest and not rest.startswith("#"):
                    return None
                return "".join(body)
            body.append(char)
            index += 1
        return None
    cut = raw.find(" #")
    if cut != -1:
        raw = raw[:cut]
    return raw.rstrip()


def _dotenv_assignment(line):
    text = line.strip()
    if not text or text.startswith("#"):
        return None
    if text.startswith("export "):
        text = text[7:].lstrip()
    if "=" not in text:
        return None
    key, raw = text.split("=", 1)
    key = key.strip()
    if not key or key[0].isdigit() or any(not (char.isalnum() or char == "_") for char in key):
        return None
    value = _dotenv_value(raw.lstrip())
    if value is None:
        return None
    return key, value


def load_dotenv(path=None):
    """Fill environment variables that are not already set, from a KEY=VALUE file.

    Blank lines and # comments are ignored. A leading "export " is allowed.
    Double quotes honor backslash, quote, n, r and t escapes; any other
    backslash stays. Single quotes are literal. An unquoted " #" starts a
    comment. CIV2AGENT_LEASE is never taken from this file. A missing file
    sets nothing. Returns the keys that were set.
    """
    file = DOTENV_FILE if path is None else Path(path)
    try:
        text = file.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return []
    except OSError as exc:
        raise GamePathError(f".env 读不了：{exc}") from exc
    applied = []
    for line in text.splitlines():
        parsed = _dotenv_assignment(line)
        if parsed is None:
            continue
        key, value = parsed
        if key.upper() in DOTENV_SKIP or key in os.environ:
            continue
        os.environ[key] = value
        applied.append(key)
    return applied


def _load_project_dotenv():
    global _dotenv_error
    try:
        load_dotenv()
    except GamePathError as exc:
        _dotenv_error = exc


if SLOT_ENV not in os.environ:
    _load_project_dotenv()
    try:
        _home = Path(os.environ.get("CIV2AGENT_HOME") or Path.home() / ".civ2agent")
        check_location(_home)
        load_dotenv(_home / ".env")
    except GamePathError as exc:
        _dotenv_error = exc


def game_root():
    """Directory that contains civ2.exe. This project does not have to live inside it.

    CIV2AGENT_GAME (the process environment, filled from .env when that variable
    was unset), else game.json {"game": "..."} in the project root, else the
    parent directory when civ2.exe is actually there. A relative path is relative
    to the project root. The directory must contain civ2.exe."""
    selected = slot()
    if selected:
        return selected.game
    if _dotenv_error is not None:
        raise _dotenv_error
    raw = (os.environ.get("CIV2AGENT_GAME") or "").strip()
    source = "CIV2AGENT_GAME"
    if not raw and GAME_FILE.is_file():
        try:
            data = json.loads(GAME_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise GamePathError(f"game.json 读不了：{exc}")
        if not isinstance(data, dict) or not isinstance(data.get("game"), str) or not data["game"].strip():
            raise GamePathError('game.json 须是 {"game": "civ2.exe 所在目录"}')
        raw = data["game"].strip()
        source = "game.json"
    if raw:
        path = Path(raw).expanduser()
        path = path.resolve() if path.is_absolute() else (AGENT_ROOT / path).resolve()
        check_location(path)
        if not (path / "civ2.exe").is_file():
            raise GamePathError(f"{source} 指向的目录里没有 civ2.exe：{path}")
        return path
    parent = AGENT_ROOT.parent.resolve()
    if (parent / "civ2.exe").is_file():
        check_location(parent)
        return parent
    raise GamePathError("没有设置游戏目录。在 .env 里写 CIV2AGENT_GAME，"
                        "或复制 game.example.json 为 game.json，或设置环境变量 CIV2AGENT_GAME")


def data_home():
    selected = slot()
    if selected:
        return selected.home
    home = Path(os.environ.get("CIV2AGENT_HOME") or Path.home() / ".civ2agent").resolve()
    check_location(home)
    return home


def games_dir():
    """Where agent-owned games live (civ2session.py); CIV2AGENT_GAMES_DIR overrides it."""
    selected = slot()
    if selected:
        return selected.games
    if _dotenv_error is not None:
        raise _dotenv_error
    games = Path(os.environ.get("CIV2AGENT_GAMES_DIR") or data_home() / "games")
    check_location(games)
    return games


def active_session():
    """The active session's lock record ({"id", "dir", ...}), or None."""
    try:
        record = json.loads(atomic.read(games_dir() / ".active"))
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) and record.get("dir") else None

