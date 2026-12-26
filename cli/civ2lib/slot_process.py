"""Match the Windows pipe server to one prepared installation and process lifetime."""
import ctypes
from ctypes import wintypes as w
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import time
from typing import NamedTuple
from civ2lib import slot_profile


class Unverified(OSError):
    pass


class Process(NamedTuple):
    pid: int
    created: str  # Decimal FILETIME. A JS number cannot round-trip 100 ns ticks.


class _ProcessEntry(ctypes.Structure):
    _fields_ = [
        ("dwSize", w.DWORD), ("cntUsage", w.DWORD), ("th32ProcessID", w.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", w.DWORD),
        ("cntThreads", w.DWORD), ("th32ParentProcessID", w.DWORD),
        ("pcPriClassBase", w.LONG), ("dwFlags", w.DWORD), ("szExeFile", w.WCHAR * 260),
    ]


@lru_cache(maxsize=1)
def _kernel():
    if os.name != "nt":
        raise Unverified("需要在 Windows 核实实例进程")
    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    entry = ctypes.POINTER(_ProcessEntry)
    for name, result, args in [
        ("CreateToolhelp32Snapshot", w.HANDLE, [w.DWORD, w.DWORD]),
        ("Process32FirstW", w.BOOL, [w.HANDLE, entry]),
        ("Process32NextW", w.BOOL, [w.HANDLE, entry]),
        ("OpenProcess", w.HANDLE, [w.DWORD, w.BOOL, w.DWORD]),
        ("QueryFullProcessImageNameW", w.BOOL, [w.HANDLE, w.DWORD, w.LPWSTR, w.LPDWORD]),
        ("GetProcessTimes", w.BOOL, [w.HANDLE] + [ctypes.POINTER(w.FILETIME)] * 4),
        ("GetExitCodeProcess", w.BOOL, [w.HANDLE, w.LPDWORD]),
        ("GetNamedPipeServerProcessId", w.BOOL, [w.HANDLE, ctypes.POINTER(w.ULONG)]),
        ("OpenMutexW", w.HANDLE, [w.DWORD, w.BOOL, w.LPCWSTR]),
        ("CloseHandle", w.BOOL, [w.HANDLE]),
    ]:
        fn = getattr(dll, name)
        fn.restype, fn.argtypes = result, args
    return dll


def _image(pid):
    api = _kernel()
    handle = api.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        name = ctypes.create_unicode_buffer(32768)
        size = w.DWORD(len(name))
        created, exited, kernel, user = (w.FILETIME() for _ in range(4))
        if not api.QueryFullProcessImageNameW(handle, 0, name, ctypes.byref(size)) or not api.GetProcessTimes(
                handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)):
            raise ctypes.WinError(ctypes.get_last_error())
        ticks = (created.dwHighDateTime << 32) | created.dwLowDateTime
        status = w.DWORD()
        if not ticks or not api.GetExitCodeProcess(handle, ctypes.byref(status)) or status.value != 259:
            raise Unverified("进程已变化")
        return Path(name.value).resolve(strict=True), Process(pid, str(ticks))
    finally:
        api.CloseHandle(handle)


def _images():
    api = _kernel()
    snapshot = api.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
    if snapshot == w.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        item = _ProcessEntry()
        item.dwSize = ctypes.sizeof(item)
        if not api.Process32FirstW(snapshot, ctypes.byref(item)):
            raise ctypes.WinError(ctypes.get_last_error())
        result = []
        while True:
            if item.szExeFile.lower() in ("civ2.exe", "civ2uialauncher.exe"):
                result.append(_image(item.th32ProcessID))
            if not api.Process32NextW(snapshot, ctypes.byref(item)):
                if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
                    raise ctypes.WinError(ctypes.get_last_error())
                return result
    finally:
        api.CloseHandle(snapshot)


def _mutex_present(name):
    api = _kernel()
    handle = api.OpenMutexW(0x100000, False, name)  # SYNCHRONIZE
    if handle:
        api.CloseHandle(handle)
        return True
    if ctypes.get_last_error() != 2:  # ERROR_FILE_NOT_FOUND
        raise ctypes.WinError(ctypes.get_last_error())
    return False


def _check_launcher(selected):
    if _mutex_present("Global\\Civ2Agent-Launch-" + (selected.id if selected else "default")):
        raise Unverified("本实例启动器仍在运行")


def absence_hint(selected):
    """Cheap backoff hint after an idle observer's pipe miss. Never proof of exit."""
    try:
        _check_launcher(selected)
        if _mutex_present("Civ2AgentP1-" + selected.id + "_"):
            return False
        try:
            (selected.games / ".active").lstat()
        except FileNotFoundError:
            _check_launcher(selected)
            return True
    except OSError:
        pass
    return False


@lru_cache(maxsize=128)
def _stock_copy(path, slot_id, digest, source, stamp):
    # Only a verified private copy can be disregarded by the default controller.
    # Do not trust a slot-shaped directory or a manifest as proof by itself.
    from civ2slot import MUTEX, SIZE, STOCK

    if stamp[1] != SIZE or source not in STOCK:
        return False
    raw = path.read_bytes()
    name = b"Civ2AgentP1-" + slot_id.encode("ascii") + b"_\0"
    if raw.count(name) != 1 or MUTEX in raw or hashlib.sha256(raw).hexdigest() != digest:
        return False
    plain = slot_profile.restore_profile(raw.replace(name, MUTEX), path.parent.parent)
    return hashlib.sha256(plain).hexdigest() == source


def _independent_copy(image):
    from civ2lib.config import GamePathError, private_path

    root = image.parent.parent
    if image.parent.name.lower() != "game" or not re.fullmatch(r"[0-9a-f]{12}", root.name):
        return False
    exe, marker = image.parent / "civ2.exe", root / "slot.json"
    try:
        for path in (image, exe, marker):
            private_path(path)
        info = exe.stat()
        data = json.loads(marker.read_text(encoding="utf-8"))
        return (isinstance(data, dict) and type(data.get("version")) is int and data["version"] == 2
                and data.get("profile") == slot_profile.PROFILE
                and data.get("slot") == root.name
                and isinstance(data.get("source_sha256"), str) and isinstance(data.get("exe_sha256"), str)
                and _stock_copy(exe, root.name, data["exe_sha256"], data["source_sha256"],
                                (info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)))
    except (GamePathError, ImportError, OSError, ValueError):
        return False


def require_profile(selected):
    """Check before a new launch, never make a live game's cleanup depend on mutable preferences."""
    from civ2lib.config import GamePathError
    try:
        if not _independent_copy(selected.game / "civ2.exe"):
            raise GamePathError("副本未绑定本槽独立配置，请用原版重新准备独立副本")
        slot_profile.launch_check(selected.root)
    except (ValueError, OSError) as exc:
        raise GamePathError("本槽独立配置或 Civ2UIA 无法核实，拒绝开局") from exc


def current(selected):
    """Complete discovery at launch/exit. None alone means confirmed absent."""
    from civ2lib.config import game_root

    game = selected.game if selected else game_root()
    # A sibling can exit between taking the snapshot and opening its PID.
    # Discard the *entire* incomplete snapshot. Never skip an unreadable PID
    # or issue another game command while rechecking process ownership.
    for attempt in range(3):
        _check_launcher(selected)
        try:
            images = _images()
            break
        except OSError:
            if attempt == 2:
                raise
            time.sleep(0.05)
    matches = []
    for image, identity in images:
        if image == game / "civ2.exe":
            matches.append(identity)
        elif image == game / "Civ2UIALauncher.exe":
            raise Unverified("本实例 Civ2UIA 仍在启动")
        elif not selected and not _independent_copy(image):
            raise Unverified("无法确认其他游戏或启动器属于独立副本")
    _check_launcher(selected)
    if len(matches) > 1:
        raise Unverified("本实例有多个游戏进程")
    return matches[0] if matches else None


def _server_pid(pipe):
    import msvcrt
    pid = w.ULONG()
    if not _kernel().GetNamedPipeServerProcessId(msvcrt.get_osfhandle(pipe.fileno()), ctypes.byref(pid)):
        raise ctypes.WinError(ctypes.get_last_error())
    return pid.value


def _owner(selected, pid):
    from civ2lib.config import game_root

    if type(pid) is not int or not 0 < pid <= 0xffffffff:
        raise Unverified("无效的游戏进程号")
    image, process = _image(pid)
    game = selected.game if selected else game_root()
    if image != game / "civ2.exe" or process.pid != pid:
        raise Unverified("游戏进程与指定安装不符")
    return process


def _bound(selected, session, process):
    # Previous default-mode sessions recorded only the PID. New sessions
    # bind a FILETIME before issuing their first game input.
    if type(session.get("game_pid")) is not int or session["game_pid"] != process.pid:
        raise Unverified("运行进程已改变")
    if (selected or "game_created" in session) and session.get("game_created") != process.created:
        raise Unverified("运行进程或创建时间已改变")


def active_pid(selected):
    """Verify a live match for terminal-event checks, never for proving absence."""
    from civ2lib.store import live_lock, require_active

    if not live_lock():
        process = current(selected)
        return process.pid if process else None
    _check_launcher(selected)
    _, session = require_active()
    process = _owner(selected, session.get("game_pid"))
    _bound(selected, session, process)
    _check_launcher(selected)
    return process.pid


def verify(selected, pipe, request):
    """Check the open handle before writing any bytes, including lease and file requests."""
    from civ2lib.store import live_lock, require_active

    # The connected handle already identifies one server. Never scan sibling
    # processes on a request, nor reuse a PID from an earlier connection.
    _check_launcher(selected)
    pid = _server_pid(pipe)
    if not pid or request.get("expected_pid", pid) != pid:
        raise Unverified("命名管道服务端与实例进程不符")
    process = _owner(selected, pid)
    observation = request.get("op") in ("hello", "snapshot", "menu")
    if not live_lock():
        # Direct default-mode commands remain available outside a managed match.
        if selected and not observation:
            raise Unverified("没有已绑定的实例，拒绝写入")
    else:
        folder, session = require_active()
        # Before pinning an existing default menu we can only observe it.
        if selected or not observation or "game_pid" in session or "game_created" in session:
            _bound(selected, session, process)
        if selected and "file" in request:
            from civ2lib.store import check_save_path
            check_save_path(folder, Path(request["file"]))
    _check_launcher(selected)
    return process.pid
